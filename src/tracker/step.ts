import { existsSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { DateTime, RecordId, type Surreal } from 'surrealdb';
import { type Static, Type } from 'typebox';
import { Value } from 'typebox/value';
import type {
  ContextRecord,
  MessageAcMet,
  MessageRecord,
  ResearchRecord,
  TaskQuestion,
  TaskRecord,
  TaskState,
  TopicRecord,
} from './db/schema.ts';
import type { TopicAnswer, TopicCandidate } from './db/topics.ts';
import { hiddenLogLine, usefulLog } from '../shared/log-noise.ts';
import { ArgvKind, concatenatedJsonCount, echoReceived } from './argv.ts';
import { changedSince, stampTree } from './changed-files.ts';
import {
  isSlowCheck,
  passedRunForTask,
  pinnedResult,
  pendingSlowChecks,
  queueSlowCheck,
  relaunchSlowCheck,
  settleSlowCheck,
  recordCheckDuration,
  checkDuration,
  slowCheckMs,
  runCheckSomewhere,
  SLOW_CHECK_CONDITION,
  activeRecipes,
  useRecipes,
} from './checkspace.ts';
import { CLI } from './cli-env.ts';
import { contextCapBanner } from './context-cap.ts';
import { attachmentListing, attachmentsForMessage, attachmentsForTask } from './db/attachments.ts';
import {
  CONTEXT_ORPHAN_COUNTER,
  correctContext,
  countCountingDownContexts,
  countScannableContexts,
  deleteContext,
  findContextByShortId,
  findNearDuplicateContextPairs,
  getContexts,
  getReferencingTasks,
  insertContext,
  linkContext,
  listContextCorrections,
  listContexts,
  listCountingDownContexts,
  listSupersededContexts,
  olderFirst,
  searchContext,
  supersedeContext,
  uncorrectContext,
  unlinkContext,
  unsupersedeContext,
} from './db/context.ts';
import { connectDb, findProjectRoot } from './db/daemon.ts';
import { createMemDb } from './db/engine.ts';
import {
  collectMoveBundle,
  heldTasks,
  rootedFindings,
  type MoveBundle,
  triagingMessages,
  removeBundle,
  seedFrom,
  writeBundle,
  transferCriterion,
} from './db/folder-move.ts';
import { hasGuideDir, ringChangeBell } from './db/guide-dir.ts';
import {
  appendMessageToTask,
  claimMessageForTriage,
  findIdenticalMessages,
  approveFinding,
  disapproveFinding,
  dismissFinding,
  editFinding,
  deleteMessage,
  editMessageText,
  FINDING_KINDS,
  type FindingKind,
  findMessageByShortId,
  getMessagesForTask,
  getTasksLinkingMessage,
  heldTriageMessage,
  holdFinding,
  INBOX_QUERY,
  type InboxMessageRow,
  inboxState,
  listClaudeMessages,
  addressFulfilledMessages,
  listHeldFindings,
  listParkedFindings,
  listFulfillmentReadyMessages,
  listUnprocessedMessages,
  requeueUntaskedMessages,
  markMessageAddressed,
  markMessageDuplicateOf,
  markMessageProcessed,
  markMessageTriageStarted,
  markMessageUnprocessed,
  parkFinding,
  parseMessageRef,
  recordMessageAcMet,
  recordMessageVerdictBy,
  recordMessageVerdictReason,
  releaseMessage,
  saveMessageAcs,
  takeOverMessage,
  TRIAGE_LEASE_MS,
  unholdFinding,
} from './db/messages.ts';
import {
  acknowledgeNote,
  answerNote,
  findNoteById,
  insertNote,
  listAcknowledgedNotes,
  listAnsweredUnacknowledgedNotes,
  listOpenNotesForTask,
  listPendingNotes,
  listUnreportedAnsweredNotes,
  markNotesReported,
} from './db/notes.ts';
import { isUnresolved, msOf, newQuestionId } from './db/schema.ts';
import { readSessionState, takeSessionState, writeSessionState } from './db/session-state.ts';
import { readFindingSettings, SettingKey, writeSetting } from './db/settings.ts';
import {
  listSkills,
  openTaggingTask,
  type SkillInput,
  storeSkillTags,
  syncSkills,
  TAGGING_TASK_TAG,
} from './db/skills.ts';
import {
  aliasesOf,
  describeTags,
  editTagAliases,
  listTagDescriptions,
  renameTag,
  tagAliases,
  taskUniqueNewTags,
  taskUniqueTagRefusal,
} from './db/tags.ts';
import {
  acKey,
  acknowledgeQuestion,
  acsRestate,
  activeTask,
  addBlockers,
  addRelated,
  answerTask,
  appendAcAliasToTask,
  appendAcToTask,
  appendTaskQuestion,
  appendWorkLog,
  archiveAllDone,
  blockedByAncestor,
  blockerFinished,
  clearPriority,
  completeTask,
  countCountingDownTasks,
  countExpiringTasks,
  counts,
  countUnprioritizedOpen,
  CycleError,
  deferTask,
  deferralText,
  isDeferred,
  deleteTaskDeep,
  dependencyChain,
  effectiveState,
  effectiveStatesFor,
  isLiveState,
  type EffectiveTaskState,
  explainPick,
  findMergeCandidates,
  findPotentialDuplicates,
  findQuestionById,
  findRestatedAc,
  findRestatedAcDeep,
  findTaskByExactAsk,
  findTaskByShortId,
  findTasksCoveringAc,
  flagMergeCandidate,
  getAncestors,
  getBlockedBy,
  getChildren,
  getDescendants,
  getRelatedBy,
  getSessionExitStatus,
  getSiblings,
  getTasksByIds,
  groupUnderNewParent,
  hasOpenQuestion,
  findingHome,
  insertTask,
  isBlocked,
  listAcknowledgedQuestions,
  listCountingDownTasks,
  listOpenQuestions,
  listPrioritized,
  LIVE_STATES,
  loadRecursiveContext,
  MergeCycleError,
  mergeTasks,
  moveTask,
  nextLeaf,
  openBlockers,
  openMergeCandidates,
  outrankingLeaf,
  type PickExplanation,
  getTask,
  prioritizeTask,
  type PriorityPlacement,
  PriorityPlacementError,
  recordAcGaps,
  type RecursiveContext,
  removeBlockers,
  reorderSiblings,
  resumableTask,
  resumeTask,
  retractAnswer,
  reviseQuestion,
  type ScopedSelectionView,
  searchTasks,
  selectionViewFor,
  setTaskState,
  settleMergeCandidate,
  settleQuestion,
  stampChangeNotice,
  stripTablePrefix,
  tagFrequencies,
  takeChangeNotice,
  updateTaskFields,
  wouldCreateBlockCycle,
} from './db/tasks.ts';
import {
  addTopicEntry,
  findOverlappingEntries,
  mergeTopicEntries,
  splitLoss,
  splitTopicEntry,
  deleteTopicEntry,
  findTopicAnswer,
  groupTopicEntriesByTag,
  findTopicEntryById,
  listAllTopicEntries,
  listTopicEntries,
  listTopicEntriesForTags,
  listMomentEntries,
  GUIDANCE_LANES,
  GUIDANCE_MOMENTS,
  listTopicEntriesFromSource,
  listTopicTags,
  normalizeTopicTag,
  normalizeTopicTags,
  pickRuleTag,
  questionTopicTags,
  briefTopicTags,
  entryFitsLane,
  isScopeTag,
  laneTag,
  LANE_TAGS,
  MOMENT_TAGS,
  type GuidanceLane,
  type GuidanceMoment,
  rankTopicsFor,
  ruleLineProblem,
  ruleTextProblem,
  topicTitle,
  topicTitleWithTags,
  TRIGGER_TAGS,
} from './db/topics.ts';
import {
  readWriteLog,
  recentWriteLogActors,
  recordWrite,
  UNATTRIBUTED_ACTOR,
  WRITE_LOG_LIMIT,
  type WriteLogEntry,
} from './db/write-log.ts';
import { linkedMessages, progressSince, questionsBlock, shortId } from './display.ts';
import { splitDoneWhen } from './done-when.ts';
import {
  justCloseNote,
  nearIdenticalNote,
  NOTE_HANDLE_SHAPE,
  noteBlock,
  noteBlocks,
  noteHandle,
  noteSigner,
  type ParsedNote,
  parseNote,
  RETIRED_MARK,
  taskNotes,
} from './dx-notes.ts';
import { embeddingText } from './embed.ts';
import { formatFootprint, freshnessLine, parseFootprint, treeFootprint } from './footprint.ts';
import { clampOutput, isNoOpCheck } from './gate.ts';
import { GUIDE_HOW, guideFor, listGuides, runGuidesPage, shownPath } from './guides.ts';
import {
  ensureParallelResearch,
  PARALLEL_HELP,
  type ParallelPageInput,
  runParallelPage,
} from './parallel-page.ts';
import { filesNotUnderRoot, normalizeFiles, premiseLines, premiseMoved } from './premise.ts';
import { runIngestPage } from './recipes/ingest.ts';
import { runLearnPage, runRecipePage } from './recipes/pages.ts';
import { loadRecipes } from './recipes/store.ts';
import {
  allSkills,
  searchSkills,
  skillsBrief,
  skillsForTags,
  taggingTask,
  untaggedSkills,
} from './skills-page.ts';
import {
  acProof,
  correctedCheck,
  READ_EXCEPTIONS,
  readsWrittenFile,
  unprovableAcs,
  workerWrittenFiles,
} from './skip-validation.ts';
import { declaresTypecheck, typecheckFailure, uncommittedFiles } from './tree-gate.ts';
import { parseUserEffect, userEffectStamp } from './user-effect.ts';

/**
 * `guide step '<json>'` — the STATELESS agent protocol, guide-cli's ONLY agent interface
 * (spec direction 2026-07-07, msgs hvqdz9pp + nlk4w0zl: "No more interactive CLI. Only this
 * stateless flow. Critical, top priority"). EVERY operation is a page here — capture, start,
 * split, complete (with per-message fulfillment verification), answer, discovery, state
 * changes, extend/enrich/delete, archive, interrupt, status, search — plus message triage.
 *
 * Protocol:
 * - Each invocation is ONE self-contained request: the previous response's `STEP {...}` JSON
 *   plus any new answer fields. No session, no stdin, no prompt-order prediction.
 * - Each response leads with a `STEP {...}` line — the EXACT state template for the next call.
 *   The state blob is simultaneously "which step am I on" and "what steps I performed".
 * - `step '{}'` routes to whatever the system needs next: unprocessed message → triage;
 *   fulfillment-ready message → fulfillment check; otherwise the work hub. A worker running
 *   alongside another declares its lane with `"role"` ("triage" | "task") and is routed within
 *   it only — see {"help":"role"}.
 * - Known answers BATCH into one call; a wrong value re-renders the same page with the error
 *   named — never an abort cascade. NO single-letter options: semantic words only; multi-values
 *   are JSON arrays.
 * - Writes are atomic per commit; an abandoned mid-flow state writes nothing.
 * - Mandatory notifications: emit <task-notification> when agents start/stop for visibility
 *   into agent lifecycle (spec msg r2gbprdo9drydcs4q671).
 */

/** Emit a task-notification for agent lifecycle events (start, stop). */
function emitTaskNotification(
  taskId: string,
  status: 'started' | 'stopped',
  summary: string,
): void {
  const now = new Date().toISOString();
  console.log('<task-notification>');
  console.log(`<task-id>${taskId}</task-id>`);
  console.log(`<status>${status}</status>`);
  console.log(`<timestamp>${now}</timestamp>`);
  console.log(`<summary>${summary}</summary>`);
  console.log('</task-notification>');
}

/**
 * One entry of `fulfillment`'s `"fulfilled": false` verdict — EITHER shape, never both:
 *
 *  - a NEW task to file for the gap: `ask` + `verify` + `summary` (all three, or none);
 *  - a LINK verdict: `{"ac":N,"task":"<existing-id>"}` — criterion N is not covered by anything on
 *    this board, and this ALREADY EXISTING task is the one that carries it. It creates nothing.
 *    A LIVE task named there now OWES that criterion (message edge + `appendAcToTask`, below); a
 *    task already DONE/archived is instead recorded as a read-only MET citation on the message
 *    (`message.ac_met`) — nothing appended to it, nothing owed, because a criterion that is
 *    already delivered is not work. That is what makes a MIXED verdict — one real gap plus one AC
 *    met by finished work — sayable in ONE call (task vlj2yhj4f8e5xlpaaoyt).
 *
 * The link shape exists because the new-task shape was the only one: a message whose uncovered
 * ACs were already carried by a live task had no truthful verdict available, so it either got a
 * DUPLICATE board or was reported "fulfilled in full". Both happened — four consecutive workers
 * stalled on msg:7pfcdux86yz90tq9nm3b (task 5mv154z6u4s3bgkefdde), whose whole versioning half
 * sat on a task with no message edge, invisible to the board. Same two writes as the triage
 * page's `"triage":"link"` (message edge + `appendAcToTask`), so a named task also becomes
 * VISIBLE on the board for the next verdict.
 */
interface GapDraft {
  ask?: string;
  summary?: string;
  verify?: string;
  /** Link verdict only: which criterion of the MESSAGE this existing task carries. */
  ac?: number;
  /** Link verdict only: short id of an existing LIVE task. Done/archived is refused — a finished
   * task cannot be what covers a criterion the verdict just called a gap. */
  task?: string;
}

interface PartDraft {
  summary?: string;
  title?: string;
  verify?: string;
  /** Split-with-notes only: handles (`dx......`) of the ORIGINAL task's notes this subtask carries
   * forward. Proposed by the calling agent per `runSplit`'s note gate, then checked for coverage.
   * A handle may appear on more than one part when the same idea is genuinely load-bearing for
   * both, but is not duplicated onto every part by default. */
  notes?: string[];
}

/** One criterion, verified on its own: what was actually checked, and what that check showed. */
interface AcCheck {
  ac: number;
  checked?: string;
  result?: string;
  /** `ac` page only: VOID a previously recorded check for this criterion — reopens verification
   * because something overturns the claim (rework, or a false positive the validator caught). Sent
   * alone; `checked`/`result` are ignored when it is set. */
  unverify?: boolean;
  /** Recorded coverage only (`PersistedAcCheck.subtask`): taken from this subtask, not checked here. */
  subtask?: string;
  /** Validator verdict only: no command can prove this criterion, so the validator judged it from
   * what `checked` read and `result` showed — this says why the requirement holds. */
  judged?: string;
  /** Which proof exception this entry rests on instead of a run (`READ_EXCEPTIONS`; 1 = no command
   * can exist). */
  exception?: number;
  /** Where the RUNNING product reaches the code this criterion is about: the entry point a user or
   * the product runs (command, page, screen, process) and the call path to the new code. */
  reachedFrom?: string;
  /** Instead of `reachedFrom`: why nothing reaches this criterion's work by nature (a removal,
   * docs, a removal, the tests themselves). */
  noEntryPoint?: string;
  /** Validator verdict only: what the validator exercised from the user's seat and what it saw. */
  accepted?: string;
  /** Validator verdict only: how `accepted` was seen — a run against the product, a spec test, a
   * look, or the user's answer. */
  acceptedBy?: AcceptedBy;
  /** Validator verdict only, when `acceptedBy` is not `run`: why a run was not possible. */
  acceptedWhyNot?: string;
}

/** How a validator saw a criterion delivered, best first. */
export const AcceptedBy = { run: 'run', spec: 'spec', looked: 'looked', user: 'user' } as const;
export type AcceptedBy = (typeof AcceptedBy)[keyof typeof AcceptedBy];

/**
 * One criterion a VALIDATE pass found UNMET, and what is still missing — the payload half of
 * `TaskRecord.ac_gaps`. `gap` is optional in the interface for the same reason `$AcCheck`'s fields
 * are: a half-filled entry must reach the gate that explains what a usable gap reads like, rather
 * than dying as a shape error.
 */
interface AcGapDraft {
  ac: number;
  gap?: string;
}

/** A branch task's recorded coverage call: criterion `ac` is carried by subtask `subtask`. */
interface AcCoverage {
  ac: number;
  subtask?: string;
}

/** `fulfillment`'s per-AC verdict: criterion `ac` of the MESSAGE is carried by linked task
 * `task`, whose own completion recorded how it was verified. */
interface AcVerdict {
  ac: number;
  task?: string;
}

/** Which pool `{"page":"context"}` lists when no "query"/"task" narrows it: the whole table, the
 * rows on an orphan countdown (unreferenced, ticking toward expiry — the cleanup pool
 * `delete-context` exists for), or the rows that DUPLICATE each other.
 *
 * `duplicates` is the only one that scores rows against EACH OTHER. The table is append-only from
 * `{"page":"discovery"}` and every page that RESOLVES a duplicate (`supersede-context`,
 * `correct-context`, `delete-context`) requires the caller to already name BOTH rows — while
 * `"query"` only scores rows against a string the caller types. So duplicates accumulated
 * unnoticed and the cleanup pages sat unusable for the one job they exist for. */
const ContextView = { all: 'all', orphaned: 'orphaned', duplicates: 'duplicates' } as const;
type ContextView = (typeof ContextView)[keyof typeof ContextView];

/** Everything a step request may carry. */
interface StepState {
  /** `parallel` only: re-run recipe self-test to switch parallel back on. */
  repair?: boolean;
  /** `parallel` only: why parallel cannot work here (impossible-verdict). */
  impossible?: string;
  /** `parallel` only: what the verdict was judged on. */
  project?: string;
  /** `research` only: skills the parent teaches the research run. */
  skills?: string[];
  /** `research` only: one record's id, to read it or record its outcome. */
  id?: string;
  /** `research` only, with `id`: the run failed, and why. */
  failed?: string;
  /** `research` only, with `failed`: the failure was a timeout. */
  timedOut?: boolean;
  page?: string;
  message?: string;
  /** `revise` only: DEPRECATED alias for `body` (see `runRevise`). Kept so existing callers do
   * not break, but it is the name that caused the 2026-09-01 data loss — a caller who means a
   * one-line heading sends it and destroys a multi-paragraph body — so revise warns whenever it
   * is used. Prefer `body`. */
  title?: string;
  /** `recipe` / `learn` only: operation name, new body, version read, trial argv, pin, version to revert to. */
  op?: string;
  recipe?: unknown;
  expect?: number;
  trial?: string[];
  pin?: boolean;
  retire?: boolean;
  revert?: number;
  /** `recipe` only: project folder whose recipe to reuse here. */
  reuse?: string;
  uses?: string[];
  /** `ingest` only: docs link or pasted note, and the recipe proposals read from it. */
  source?: string;
  proposals?: unknown;
  /** `revise` only: replacement task BODY — the multi-paragraph text every page prints as the
   * task's identity (stored as `TaskRecord.title`). Every OTHER page that writes it does so
   * through `ask`/`template`/`parts`; this is the one deliberate exception, for correcting it
   * from OUTSIDE the task without starting it. */
  body?: string;
  /** `triage`: the AC board extracted from a MESSAGE. `revise`: acceptance criteria appended
   * directly to a named task — the only AC write path for a task with no message behind it
   * (anything filed via `capture`), which otherwise met the completion gate with nothing to be
   * checked against. */
  acs?: string[];
  /** `extend` only: the subtask is a FINDING made while working the parent — marked, and served
   * before the parent's other subtasks (see `TaskRecord.finding`). */
  finding?: boolean;
  /** `revise` only: 1-based indices of the criteria to REMOVE from a named task, addressed the way
   * every other AC field addresses them (the `Criteria (N)` board, `acChecks`' `ac`). The inverse
   * of `acs`, and the only way a task whose scope was merged wrongly can be un-merged: without it
   * the append-only contract made the criteria of a mis-merge unrecoverable by any supported call
   * (q34ubbhhnhx31r2w4rjz), and the only route left was a direct `updateTaskFields` bypass with no
   * receipt, no write-log entry and no confirm gate. Refused without `"confirm": true`, which
   * prints the exact criteria it would drop first. */
  acDrops?: number[];
  /** `triage` only: consent to OVERWRITE a message's stored AC board with the `acs` in this
   * request. Without it a DIFFERING resubmission is refused, because the caller's `ac:N` mapping
   * was computed against the list it typed while every later verdict is judged against the stored
   * one — a stored board in a different ORDER attaches criteria to the wrong tasks in silence
   * (uirqtxe3fwcainre9o60). Deliberately NOT `confirm`, which a triage call already spends on the
   * extract in the same payload. */
  acsReplace?: boolean;
  ac?: number;
  resolved?: number[];
  triage?: 'done' | 'extract' | 'link';
  ask?: string;
  verify?: string;
  summary?: string;
  type?: 'feedback' | 'task';
  tags?: string | string[];
  tag?: string;
  constraints?: string;
  confirm?: boolean;
  /** `merge` only: the OTHER half of settling a merge nomination — "I read both tickets and they
   * are NOT one job". Writes the ruling onto `task`'s `merge_candidates` entry for `to` and merges
   * nothing, so the pair is never nominated again. No `confirm` gate: recording a ruling destroys
   * nothing. */
  separate?: boolean;
  tasks?: string | string[];
  template?: PartDraft[];
  targets?: string[];
  no_work?: boolean;
  /** `triage` only: a STANDING RULE the message states, filed into the topic index under `tags`
   * (each an existing tag, or a new one that follows `{"help":"topic"}`) with `text` opening on a short
   * title line. Rides along with any verdict on the pinned head — a rule-only message pairs it
   * with the zero-work close. An ARRAY files several: one message may state several rules, and
   * they are filed all-or-nothing. `topic` only: the entry's one-line rule, a plain string. */
  rule?: string | TriageRule | TriageRule[];
  /** `triage` only: the RECORDING EXIT for a message that is not the queue head — the short id of
   * the earlier message (or the task) that already covers it. Writes the link and dispositions the
   * message, so a worker that can SEE its item is already covered says so in one call instead of
   * idling on a refusal it cannot act on. Never a checkout: the head stays untouched. */
  covered_by?: string;
  depth?: number;
  messages?: string | string[];
  task?: string;
  /** `delete-context` / `supersede-context` only: the short id of a SHARED-CONTEXT row (the id
   * {"page":"discovery"} echoes when it writes one). Never a task — `task` names those. On
   * `supersede-context` it is the row being RETIRED; `to` names the row that replaces it. */
  context?: string;
  /** `context` only: which pool to list when nothing narrows the request. */
  view?: ContextView;
  parts?: PartDraft[];
  evidence?: string;
  check?: string;
  /** RETIRED on `complete` — kept only so the gate can name it and teach the replacement. It was
   * a bulk self-attestation (1-based indices of "fulfilled" ACs) that never said what was checked
   * or what it showed, so echoing `[1,2,3]` was the cheapest passing move. Use `acChecks`. */
  acDecisions?: number[];
  /** `complete` only: ONE entry per criterion the agent verified itself — `ac` is the 1-based
   * index, `checked` is what it actually ran/read, `result` is what that showed. Every criterion
   * the task is responsible for needs its own entry (see runComplete's per-AC gate); a task with
   * no ACs has exactly one criterion, its done-when. */
  acChecks?: AcCheck[];
  /** `reject` only: ONE entry per criterion the VALIDATE pass found unmet — `ac` is the 1-based
   * index into the same criteria board `acChecks` answers, `gap` is what is still missing, said so
   * a fresh worker can act on it without re-running the check. Several entries may name one `ac`.
   * This is where a validator's findings go INSTEAD of `{"page":"question"}`: unfinished work is
   * not a decision the user has to make. */
  acGaps?: AcGapDraft[];
  /** `complete` on a BRANCH task (one with subtasks) only: the agent's recorded coverage call —
   * criterion `ac` of this task is already verified by subtask `subtask`'s own completion, so the
   * branch is not asked to re-verify it. guide-cli has no model in it and cannot make this call
   * itself; it only presents both AC sets and checks that `subtask` is really a child of the task. */
  acCoverage?: AcCoverage[];
  /** `complete` on a task WITH subtasks only: the worker's declaration that this task's done-when
   * is about its OWN work (a census, a plan, a decision) and NOT about its subtree's outcome — the
   * children are follow-up work it files but does not perform. Sending `false` lifts the
   * all-or-nothing parent gate for THIS completion; it does not touch the children, and it is
   * refused alongside `acCoverage`, because nothing unfinished can carry a criterion's
   * verification. The default (absent, or `true`) is the UMBRELLA reading: the parent owns the
   * subtree and cannot finish before it does. */
  subtreeOwned?: boolean;
  /** `complete` only, optional: what the user sees, as
   * `reload: <what shows after Reload Window>` or `none: <why nothing user-visible changed>`.
   * See tracker/user-effect.ts. */
  userEffect?: string;
  /** Validator verdict only: how the delivery fulfils the originating request, judged against it. */
  request?: string;
  /** Validator verdict: the folder whose "validate" recipe it followed. */
  guides?: string[];
  /** `complete` only, when `task.pending_review` is set (new AC/context arrived mid-progress —
   * see TaskRecord.pending_review): explicit confirmation the worker re-read the change and
   * reconciled against it. Required before `complete` will clear the flag and move to `done`. */
  acknowledgeReview?: boolean;
  /** `moment` only: which moment's user rules are read — `start`, `progress` or `end`. */
  at?: string;
  fulfilled?: boolean;
  /** `fulfillment` only: ONE entry per AC of the MESSAGE — which linked task covers it. The
   * message's unit of verification is its triage AC board, not one boolean for the whole ask, so
   * `fulfilled: true` is refused until every criterion has been answered (see runFulfillment).
   * The page renders each named task's recorded "Criteria verified" stamp, so the verdict is read
   * off the checks those tasks actually ran rather than recalled. */
  acVerdicts?: AcVerdict[];
  gaps?: GapDraft[];
  /** `fulfillment` only: WHY the verdict was reached, in the agent's own words — about the verdict
   * AS A WHOLE, not about one criterion (`acVerdicts` names carriers; `gaps` already carry
   * ask/verify/summary prose). Accepted on BOTH verdict sides and persisted on the message
   * (`MessageRecord.verdict_reason`), so a green given on SUBSTANCE over an AC's literal wording
   * is auditable instead of reading as a clean pass. Optional; empty/whitespace-only is refused
   * rather than stored. */
  reason?: string;
  answer?: string;
  /** `TaskQuestion.id` — the ONLY selector the `answer` page accepts (positions drift; see
   * TaskQuestion.id). On `question` it selects which parked question the call MOVES, SETTLES or
   * REVISES; its absence there means "park a new one". */
  question?: string;
  /** `question` only: short id of the task the question should hang on instead. Moves an
   * already-parked question (mis-parked on the wrong task) to that task, so the source task can
   * be completed without answering or deleting a real pending USER decision. */
  move_to?: string;
  /** `question` only, from a validator: the criteria (1-based) the user is asked to confirm by eye,
   * because no command can prove them. Stored as `TaskQuestion.confirm_acs`. */
  confirmAcs?: number[];
  /** `question` with `confirmAcs`: what in the requirement itself is unclear. A clear requirement
   * is the validator's to judge, never the user's to confirm. */
  unclear?: string;
  /** `question` only: the resolution that RECORDED EVIDENCE (or the code) already determines —
   * SETTLES the named question. Written by the worker, stored in `TaskQuestion.settled`, and never
   * in `answer`, so it can never be rendered or quoted back as the user's words. Requires
   * `evidence`; refused without it. Never for a genuine PREFERENCE, or a decision about the user's
   * own machine, product or priorities — those are still theirs to answer. */
  settled?: string;
  text?: string;
  /** `discovery`: the text is a standing ruling — refused toward the topic page. */
  ruling?: boolean;
  note?: string;
  /** `ClaudeNoteRecord.id` — the ONLY selector the `note` page accepts to answer a previously
   * pending note (mirrors `question`'s id-not-position rule). */
  /** `topic` only: a `TopicRecord` handle (`t` + 6 base36 chars), the id the page prints beside
   * every entry. The ONLY selector for removing one — positions in a tag's list drift as entries
   * are appended, the same id-not-position rule `question` and `noteId` follow. */
  topicId?: string;
  /** `topic` only: the entry handles to load IN FULL after reading a tag's titles — the second
   * half of the two-step lookup. */
  topicIds?: string | string[];
  /** `topic` filing: existing entry handles the new rule overlaps — all become ONE entry, losslessly. */
  mergeWith?: string | string[];
  /** `topic` filing: the new rule is NOT a restatement of the overlapping entries the page named. */
  distinct?: boolean;
  /** `topic` + `topicId`: the parts one entry splits into — together they must keep its every line and tag. */
  splitInto?: { tags?: string[]; text?: string; rule?: string }[];
  /** `skills` only: words to match over skill names and descriptions. */
  search?: string;
  /** `skills` only: print every skill's description. */
  all?: boolean;
  /** `skills` only: the skill names the caller's lane is offered; every read is narrowed to them. */
  only?: string[];
  /** `skills`, HOST ONLY: the skills on offer now, hashed — answers which are untagged. */
  catalog?: SkillInput[];
  /** `skills`: tags (the tagging worker) and/or a description (the host, for built-ins), per skill. */
  tagged?: Record<string, { tags?: string[]; description?: string }>;
  /** `skills`: the meaning of each tag the tagging worker coined. */
  meanings?: Record<string, string>;
  /** extract, capture, retag, topic, skills: optional one-line description per tag, stored on the `tag` row. */
  tagDescriptions?: Record<string, string>;
  /** extract, capture: list each tag with its description; off by default, names only. */
  showTagDescriptions?: boolean;
  /** `tag-alias`: words to make aliases of "tag", and aliases to drop from it. */
  add?: string[];
  remove?: string[];
  /** `skills`: the tagging worker's view — rules, tags in use, every untagged skill. */
  untagged?: boolean;
  /** `skills`, HOST ONLY: file one skill-tagging task when skills are untagged and none is open. */
  fileTagTask?: boolean;
  /**
   * `question` only: "the topics this task carries do NOT answer this — park it for the user
   * anyway". The override on the topic-answer path (`resolveQuestionFromTopics`), and the reason
   * that path is allowed to be decisive: a worker that disagrees with the entry it was answered
   * from pays one call to say so, while the user pays nothing either way.
   */
  escalate?: boolean;
  noteId?: string;
  /** `note` only. WITH `noteId`: the USER acknowledges that answered note — it leaves the board
   * and stays readable (see `ClaudeNoteRecord.acknowledged_at`). WITHOUT `noteId`: list what has
   * already been acknowledged, which is the read-back route that keeps acknowledging from being a
   * delete. One field rather than two because the page already keys every branch on `noteId`. */
  acknowledge?: boolean;
  /** `rename-tag` only: the tag's current name (`to` = its new one). */
  from?: string;
  to?: string;
  query?: string;
  move_children?: boolean;
  clear?: boolean;
  before?: string;
  after?: string;
  first?: boolean;
  /** `prioritize` only: WHY this rank was given — the argument for the placement, stored on the
   * task (`TaskRecord.priority_why`) and printed next to the rank by `order`. Not the reason the
   * TASK exists (that is `ask`/the body): the reason it outranks its neighbours, which is what
   * keeps the next reader from re-ranking over a decision that was argued. */
  why?: string;
  on?: string | string[];
  /** `defer` only: the ISO time the task is served again. */
  until?: string;
  /** `defer` only: what to redo when the task comes back, and what follows. */
  next?: string;
  position?: number;
  /** `move-folder`: the folder (a tracker root) the task or message moves to. Triage `extract`:
   * the folder the criterion belongs to — another tracker gets it, an untracked one is noted. */
  folder?: string;
  /** `null` is a VALUE here, distinct from absent: `move` reads it as "lift to root", while
   * absent means "not told yet" and re-prompts. */
  parent?: null | string;
  children?: string | string[];
  help?: string;
  researchGate?: 'no' | 'yes';
  researchSubtaskCreated?: boolean;
  qualityReview?: 'polished' | 'review';
  checkDuplicates?: boolean;
  ignoreDuplicates?: boolean;
  duplicateAction?: 'create' | 'link' | 'merge';
  duplicateTarget?: string;
  /** `capture` only: the task this filing is follow-up work FOR — the new task takes on every
   * message that task is linked to, so those messages' fulfillment boards list it and wait. */
  followUpOf?: string;
  allMessages?: boolean;
  role?: 'task' | 'triage';
  /** The write is the USER's. Never trusted from a payload: `runStep` refuses it unless the
   *  process-level caller is `user` (cli-env.ts `Caller`), and sets it when it is. */
  fromUser?: boolean;
  /** `show` only: also print the retired notes, which every other surface hides. */
  retiredNotes?: boolean;
  /** `enrich` only: `holds` = the worker checked the task's premise against the current code and
   *  the problem is still there, so the task is re-stamped (see tracker/premise.ts). */
  premise?: 'holds';
  /** `triage`, `capture`, `revise`, `enrich`: files read to understand the task's problem, added to
   *  its `files` — what the premise check watches (see tracker/premise.ts). `handoff`: files and
   *  line ranges the worker already read (`path:from-to`), carried in the entry for the successor. */
  files?: string[];
  /** `park` only: what the finding reports — one of `FINDING_KINDS`. */
  kind?: string;
  /** `findings` only: parked findings the user approves into triage / dismisses, takes an
   *  approval back from (`disapprove`), or puts on / takes off hold. */
  approve?: string | string[];
  dismiss?: string | string[];
  disapprove?: string | string[];
  hold?: string | string[];
  unhold?: string | string[];
  /** `findings` only: the global autoaccept switch for parked findings. */
  autoaccept?: boolean;
  /** `findings` only: the user's standing capture policy ("" clears it). */
  policy?: string;
  /** `inbox`: the untriaged message the user rewrites to `text`. `findings`: the undecided finding
   *  whose `text` and/or context (`note`, "" clears it) the user changes. */
  edit?: string;
  /** `inbox` only: the message the user takes over from triage to edit it. */
  takeover?: string;
  /** `inbox` only: the taken-over message the user sends back to triage. */
  release?: string;
  /** `inbox` only: the untriaged message the user deletes — previewed until `confirm` is true. */
  delete?: string;
  /**
   * READ-ONLY CALL: render the page, claim nothing. The stop gates run a bare `step` on EVERY stop
   * purely to build their block message (`hooks/nonstop.sh`, `hooks/subagent.sh`) — and both of the
   * router's claim-on-read branches fired on that render: the triage page checked the queue head
   * out (`markMessageTriageStarted`) and a task-lane call started the next leaf (`runStart`). So
   * the gate WROTE the occupancy it then read back as "this worker still owns an unresolved unit"
   * and re-served that same unit at the next stop — measured live: `triaging` went 0 -> 1 on a stop
   * that had just released the worker, and the following stop answered "WORKER TURN NOT COMPLETE"
   * with the head of the queue, defeating the one-item-one-worker contract every surface states.
   * A probe answers "what would you serve next" without becoming the thing that was served.
   */
  probe?: boolean;
  /** `writes` only: whose landed writes to list. Omitted, the page answers for the CALLER'S
   * SESSION — the session id the environment names (see `resolveActor`), which is what a resuming
   * worker wants, and which also covers its siblings and the parent that spawned it. Stated, it
   * reads another SESSION's log, the one ask the environment cannot serve: a run resumed under a
   * new session id, handed its predecessor's id, can still read what that run landed. It does NOT
   * narrow to one worker — no session holds a per-worker log to name. */
  actor?: string;
  limit?: number;
}

// ─── TypeBox schema for step requests ───────────────────────────────────────
// Used by validateStepRequest() for structured validation error messages. That is its ONLY job:
// there is no `{"help":"<page>","schema":true}` rendering, and this comment used to claim one.
// `schema` is not a StepState field and StepSchema is `additionalProperties: false`, so sending
// it answered `⚠ unknown field(s): schema.` — a promise the code refused at the door.
// Nor could it be honoured as written: StepSchema is ONE flat request shape whose fields are
// almost all optional, not a per-page contract, so there is no `<page>` schema to print. The
// per-page contract an agent needs is the prose in HELP_TOPICS (`{"help":"<page>"}`) plus the
// STEP line every response echoes back as the template for the next call.

/** One standing rule a triage call files into the topic index — see `StepState.rule`. `tag` is the
 *  single-tag form it had before `tags`, still read so an older prompt's call is not refused. */
const $TriageRule = Type.Object({
  tags: Type.Optional(Type.Array(Type.String())),
  tag: Type.Optional(Type.String()),
  text: Type.Optional(Type.String()),
  rule: Type.Optional(Type.String()),
  mergeWith: Type.Optional(Type.Array(Type.String())),
  distinct: Type.Optional(Type.Boolean()),
});
type TriageRule = {
  tags?: string[];
  tag?: string;
  text?: string;
  rule?: string;
  mergeWith?: string[];
  distinct?: boolean;
};

const $PartDraft = Type.Object({
  summary: Type.Optional(Type.String()),
  title: Type.Optional(Type.String()),
  verify: Type.Optional(Type.String()),
  notes: Type.Optional(Type.Array(Type.String())),
});
// `checked`/`result` are optional in the SCHEMA on purpose: a missing one must reach the per-AC
// gate, which explains what a real check looks like, instead of dying as a shape error.
const $AcCheck = Type.Object({
  ac: Type.Integer({ minimum: 1 }),
  checked: Type.Optional(Type.String()),
  result: Type.Optional(Type.String()),
  unverify: Type.Optional(Type.Boolean()),
  judged: Type.Optional(Type.String()),
  exception: Type.Optional(Type.Integer()),
  reachedFrom: Type.Optional(Type.String()),
  noEntryPoint: Type.Optional(Type.String()),
  accepted: Type.Optional(Type.String()),
  acceptedBy: Type.Optional(Type.Enum(AcceptedBy)),
  acceptedWhyNot: Type.Optional(Type.String()),
});
// `gap` optional in the SCHEMA for the same reason as $AcCheck's fields — see `AcGapDraft`.
/**
 * No `minimum` on purpose, unlike its `$AcCoverage` neighbour: `runReject` range-checks `ac`
 * against THIS task's criteria and answers with every bad index at once plus the numbered criteria
 * board. A schema bound would intercept `0` first and answer "must be >= 1" — true, useless, and it
 * hides the other bad entries in the same payload behind one round trip each.
 */
const $AcGapDraft = Type.Object({
  ac: Type.Integer(),
  gap: Type.Optional(Type.String()),
});
const $AcCoverage = Type.Object({
  ac: Type.Integer({ minimum: 1 }),
  subtask: Type.Optional(Type.String()),
});
// `task` optional in the SCHEMA for the same reason as $AcCheck's fields: a missing one must
// reach the per-AC verdict gate, which shows the board, not die as a shape error.
const $AcVerdict = Type.Object({
  ac: Type.Integer({ minimum: 1 }),
  task: Type.Optional(Type.String()),
});
// Every field optional for the same reason as $AcVerdict's: a half-filled entry must reach the
// per-entry gate below, which names both shapes, not die as a shape error.
const $GapDraft = Type.Object({
  ask: Type.Optional(Type.String()),
  summary: Type.Optional(Type.String()),
  verify: Type.Optional(Type.String()),
  ac: Type.Optional(Type.Integer({ minimum: 1 })),
  task: Type.Optional(Type.String()),
});

const StepSchema = Type.Object(
  {
    page: Type.Optional(Type.String()),
    message: Type.Optional(Type.String()),
    title: Type.Optional(Type.String()),
    body: Type.Optional(Type.String()),
    op: Type.Optional(Type.String()),
    recipe: Type.Optional(Type.Unknown()),
    expect: Type.Optional(Type.Integer({ minimum: 0 })),
    trial: Type.Optional(Type.Array(Type.String())),
    pin: Type.Optional(Type.Boolean()),
    retire: Type.Optional(Type.Boolean()),
    revert: Type.Optional(Type.Integer({ minimum: 1 })),
    uses: Type.Optional(Type.Array(Type.String())),
    reuse: Type.Optional(Type.String()),
    source: Type.Optional(Type.String()),
    proposals: Type.Optional(Type.Unknown()),
    acs: Type.Optional(Type.Array(Type.String())),
    finding: Type.Optional(Type.Boolean()),
    acDrops: Type.Optional(Type.Array(Type.Integer({ minimum: 1 }))),
    acsReplace: Type.Optional(Type.Boolean()),
    ac: Type.Optional(Type.Integer({ minimum: 1 })),
    resolved: Type.Optional(Type.Array(Type.Integer({ minimum: 1 }))),
    triage: Type.Optional(Type.Enum({ done: 'done', extract: 'extract', link: 'link' })),
    ask: Type.Optional(Type.String()),
    verify: Type.Optional(Type.String()),
    summary: Type.Optional(Type.String()),
    type: Type.Optional(Type.Enum({ feedback: 'feedback', task: 'task' })),
    tags: Type.Optional(Type.Union([Type.String(), Type.Array(Type.String())])),
    tag: Type.Optional(Type.String()),
    constraints: Type.Optional(Type.String()),
    confirm: Type.Optional(Type.Boolean()),
    // `merge`'s OTHER exit. It was on the interface, in PAGE_FIELDS['merge'] and read by the
    // handler, but never declared here — so the one call that records "I read both tickets and
    // they are NOT one job" was rejected by validation as an undeclared field, and the merge page
    // had no working "not the same job" exit at all.
    separate: Type.Optional(Type.Boolean()),
    tasks: Type.Optional(Type.Union([Type.String(), Type.Array(Type.String())])),
    template: Type.Optional(Type.Array($PartDraft)),
    targets: Type.Optional(Type.Array(Type.String())),
    no_work: Type.Optional(Type.Boolean()),
    rule: Type.Optional(Type.Union([Type.String(), $TriageRule, Type.Array($TriageRule)])),
    covered_by: Type.Optional(Type.String()),
    depth: Type.Optional(Type.Integer({ minimum: 0 })),
    messages: Type.Optional(Type.Union([Type.String(), Type.Array(Type.String())])),
    task: Type.Optional(Type.String()),
    context: Type.Optional(Type.String()),
    view: Type.Optional(Type.Enum(ContextView)),
    parts: Type.Optional(Type.Array($PartDraft)),
    evidence: Type.Optional(Type.String()),
    check: Type.Optional(Type.String()),
    acDecisions: Type.Optional(Type.Array(Type.Integer({ minimum: 1 }))),
    acChecks: Type.Optional(Type.Array($AcCheck)),
    acGaps: Type.Optional(Type.Array($AcGapDraft)),
    acCoverage: Type.Optional(Type.Array($AcCoverage)),
    subtreeOwned: Type.Optional(Type.Boolean()),
    userEffect: Type.Optional(Type.String()),
    request: Type.Optional(Type.String()),
    guides: Type.Optional(Type.Array(Type.String())),
    acknowledgeReview: Type.Optional(Type.Boolean()),
    at: Type.Optional(Type.String()),
    done: Type.Optional(Type.Boolean()),
    fulfilled: Type.Optional(Type.Boolean()),
    acVerdicts: Type.Optional(Type.Array($AcVerdict)),
    gaps: Type.Optional(Type.Array($GapDraft)),
    reason: Type.Optional(Type.String()),
    answer: Type.Optional(Type.String()),
    question: Type.Optional(Type.String()),
    move_to: Type.Optional(Type.String()),
    confirmAcs: Type.Optional(Type.Array(Type.Integer({ minimum: 1 }))),
    unclear: Type.Optional(Type.String()),
    settled: Type.Optional(Type.String()),
    text: Type.Optional(Type.String()),
    ruling: Type.Optional(Type.Boolean()),
    note: Type.Optional(Type.String()),
    noteId: Type.Optional(Type.String()),
    topicId: Type.Optional(Type.String()),
    topicIds: Type.Optional(Type.Union([Type.String(), Type.Array(Type.String())])),
    mergeWith: Type.Optional(Type.Union([Type.String(), Type.Array(Type.String())])),
    distinct: Type.Optional(Type.Boolean()),
    splitInto: Type.Optional(
      Type.Array(
        Type.Object({
          tags: Type.Optional(Type.Array(Type.String())),
          text: Type.Optional(Type.String()),
          rule: Type.Optional(Type.String()),
        }),
      ),
    ),
    search: Type.Optional(Type.String()),
    all: Type.Optional(Type.Boolean()),
    only: Type.Optional(Type.Array(Type.String())),
    catalog: Type.Optional(
      Type.Array(
        Type.Object({
          name: Type.String(),
          hash: Type.String(),
          description: Type.String(),
          location: Type.Optional(Type.String()),
        }),
      ),
    ),
    tagged: Type.Optional(
      Type.Record(
        Type.String(),
        Type.Object({
          tags: Type.Optional(Type.Array(Type.String())),
          description: Type.Optional(Type.String()),
        }),
      ),
    ),
    meanings: Type.Optional(Type.Record(Type.String(), Type.String())),
    tagDescriptions: Type.Optional(Type.Record(Type.String(), Type.String())),
    showTagDescriptions: Type.Optional(Type.Boolean()),
    add: Type.Optional(Type.Array(Type.String())),
    remove: Type.Optional(Type.Array(Type.String())),
    untagged: Type.Optional(Type.Boolean()),
    fileTagTask: Type.Optional(Type.Boolean()),
    escalate: Type.Optional(Type.Boolean()),
    acknowledge: Type.Optional(Type.Boolean()),
    from: Type.Optional(Type.String()),
    to: Type.Optional(Type.String()),
    query: Type.Optional(Type.String()),
    move_children: Type.Optional(Type.Boolean()),
    clear: Type.Optional(Type.Boolean()),
    before: Type.Optional(Type.String()),
    after: Type.Optional(Type.String()),
    first: Type.Optional(Type.Boolean()),
    why: Type.Optional(Type.String()),
    on: Type.Optional(Type.Union([Type.String(), Type.Array(Type.String())])),
    until: Type.Optional(Type.String()),
    next: Type.Optional(Type.String()),
    skills: Type.Optional(Type.Array(Type.String())),
    id: Type.Optional(Type.String()),
    failed: Type.Optional(Type.String()),
    timedOut: Type.Optional(Type.Boolean()),
    position: Type.Optional(Type.Integer()),
    folder: Type.Optional(Type.String()),
    parent: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    children: Type.Optional(Type.Union([Type.String(), Type.Array(Type.String())])),
    help: Type.Optional(Type.String()),
    researchGate: Type.Optional(Type.Enum({ yes: 'yes', no: 'no' })),
    researchSubtaskCreated: Type.Optional(Type.Boolean()),
    qualityReview: Type.Optional(Type.Enum({ polished: 'polished', review: 'review' })),
    checkDuplicates: Type.Optional(Type.Boolean()),
    ignoreDuplicates: Type.Optional(Type.Boolean()),
    duplicateAction: Type.Optional(Type.Enum({ create: 'create', merge: 'merge', link: 'link' })),
    duplicateTarget: Type.Optional(Type.String()),
    followUpOf: Type.Optional(Type.String()),
    allMessages: Type.Optional(Type.Boolean()),
    /**
     * THE LANE THE CALLER IS, and every lane the harness runs has to be namable here. `validate`
     * was missing, and the omission was not cosmetic: the validate lane's supervisor declares its
     * lane on the question it parks on a stopped run (`onSupervisorStop`), the enum refused the
     * value, and the park failed with exit 1 — so a validate run that the supervisor had decided
     * to escalate was never taken out of the pool, the lane picked it up again seconds later, and
     * the count of runs-that-ended-with-nothing climbed with nothing to show for it. Measured
     * 2026-09-21 on task 4ji75w35a9xqwdolhwao: thirteen runs, ten refused parks, no question the
     * user could answer. A lane the tracker cannot name is a lane whose escalations go nowhere.
     */
    role: Type.Optional(Type.Enum({ task: 'task', triage: 'triage', validate: 'validate' })),
    /**
     * "This enrich is from the USER (or the host acting for them), not from an agent" — the one
     * thing `role` cannot say, because `role` names a LANE and the user is not a lane.
     *
     * It exists because `notifyRunningAgent` treats an unlabelled caller as the HOLDER and stays
     * silent (a self-write is never news, see its docblock), which is right for a worker and wrong
     * for the user: context the user adds mid-flight is the one kind that ALWAYS has to reach the
     * running worker. A separate boolean rather than a third `role` value on purpose — `role` is
     * read as the lane by `work`, `next`, `start` and the dispatch echo, and a "user" lane would
     * have to be excluded from every one of them.
     */
    fromUser: Type.Optional(Type.Boolean()),
    retiredNotes: Type.Optional(Type.Boolean()),
    premise: Type.Optional(Type.Literal('holds')),
    files: Type.Optional(Type.Array(Type.String())),
    kind: Type.Optional(Type.String()),
    approve: Type.Optional(Type.Union([Type.String(), Type.Array(Type.String())])),
    dismiss: Type.Optional(Type.Union([Type.String(), Type.Array(Type.String())])),
    disapprove: Type.Optional(Type.Union([Type.String(), Type.Array(Type.String())])),
    hold: Type.Optional(Type.Union([Type.String(), Type.Array(Type.String())])),
    unhold: Type.Optional(Type.Union([Type.String(), Type.Array(Type.String())])),
    autoaccept: Type.Optional(Type.Boolean()),
    policy: Type.Optional(Type.String()),
    edit: Type.Optional(Type.String()),
    takeover: Type.Optional(Type.String()),
    release: Type.Optional(Type.String()),
    delete: Type.Optional(Type.String()),
    probe: Type.Optional(Type.Boolean()),
    repair: Type.Optional(Type.Boolean()),
    impossible: Type.Optional(Type.String()),
    project: Type.Optional(Type.String()),
    actor: Type.Optional(Type.String()),
    limit: Type.Optional(Type.Integer({ minimum: 1 })),
  },
  { additionalProperties: false },
);

type StepRequest = Static<typeof StepSchema>;

/** Human-readable mapping from a schema path (e.g. `/triage`) to a help topic. */
const SCHEMA_HELP: Record<string, string> = {
  '/acs': '{"help":"acs"} — AC-first: submit all ACs before task work.',
  '/triage': '{"help":"triage"} — AC-first process: extract | link | done.',
  '/task': '{"help":"task"} — use short id (e.g. "abc123").',
  '/page': '{"help":"pages"} — all valid pages.',
};

/**
 * Render a schema `instancePath` (`/acChecks/0/ac`) as the path a caller can actually type
 * (`acChecks[0].ac`).
 *
 * Every branch below used to print `instancePath.slice(1)` at best (a slash path) and a bare
 * property name at worst, so nothing in a nested-array failure ever named the CONTAINER — one
 * typo in an `acChecks` entry read as a missing top-level field.
 */
function renderInstancePath(instancePath: string): string {
  return instancePath
    .split('/')
    .filter(Boolean)
    .reduce((acc, seg) => (/^\d+$/.test(seg) ? `${acc}[${seg}]` : acc ? `${acc}.${seg}` : seg), '');
}

/** The value the error actually points at. `required` must be tested against THIS, not the
 *  top-level request, or a missing nested key reads as a missing top-level field. */
function valueAtInstancePath(raw: unknown, instancePath: string): unknown {
  let cur: unknown = raw;
  for (const seg of instancePath.split('/').filter(Boolean)) {
    if (cur === null || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[seg];
  }
  return cur;
}

/** Walk a `schemaPath` (`#/properties/acChecks/items`) back to the sub-schema it names. TypeBox's
 *  ValueError carries the path but not the schema, and the shape hint needs the schema. */
function schemaAtSchemaPath(schemaPath: string): unknown {
  let cur: unknown = StepSchema;
  for (const seg of schemaPath.split('/').filter(s => s && s !== '#')) {
    if (cur === null || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[seg];
  }
  return cur;
}

/**
 * One worked example of the shape an object sub-schema wants, built FROM that schema so every
 * nested entry type describes itself — $AcCheck, $AcCoverage, $AcVerdict and $PartDraft all nest
 * the same way and used to produce the same unnamed failure.
 */
function shapeExample(schemaPath: string): string | undefined {
  const props = (schemaAtSchemaPath(schemaPath) as { properties?: Record<string, unknown> })
    ?.properties;
  if (!props) return undefined;
  const placeholder = (spec: unknown) => {
    const type = (spec as undefined | { type?: string })?.type;
    if (type === 'integer' || type === 'number') return 'N';
    if (type === 'boolean') return 'true';
    if (type === 'array') return '[...]';
    return '"..."';
  };
  return `{${Object.entries(props)
    .map(([key, spec]) => `"${key}":${placeholder(spec)}`)
    .join(',')}}`;
}

/**
 * The refused fields that are a DECLARATION drift rather than a caller mistake: named by the
 * page's own allowlist, yet missing from the schema that just refused them. Pure and
 * list-injected on purpose — `step.test.ts` feeds it a synthetic drift, because the real lists
 * are (and should stay) in agreement, so no live payload can exercise this branch.
 */
export function undeclaredFields(
  refused: readonly string[],
  pageFields: readonly string[],
  schemaFields: readonly string[],
): string[] {
  return refused.filter(f => pageFields.includes(f) && !schemaFields.includes(f));
}

/**
 * Does this value look like an `acChecks` array that landed in the wrong field?
 *
 * The dispatch brief every worker reads says `complete refuses evidence without
 * [{"ac":1,"checked":...,"result":...}]`, which reads as "put that array IN evidence" — so
 * sending it there is a MEASURED mistake (task 6vm2fomaklhx4zihsg57), and the generic type
 * reporter answered it with "make it a string", advice that throws the per-AC checks away.
 * Entries are matched on `ac`/`checked`/`result` rather than validated: this only decides WHICH
 * refusal to print, and a half-built entry is the same misplacement as a complete one.
 */
function looksLikeAcChecks(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every(
      entry =>
        typeof entry === 'object' &&
        entry !== null &&
        !Array.isArray(entry) &&
        ['ac', 'checked', 'result'].some(k => k in (entry as Record<string, unknown>)),
    )
  );
}

/** Validate a step request against the StepSchema, returning a promptError-friendly
 *  error/fix/help tuple on failure, or the parsed state on success. */
function validateStepRequest(
  raw: unknown,
):
  | { state: StepRequest }
  | { valid: false; error: string; fix: string; help?: string; example?: string } {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return {
      valid: false,
      error: 'request must be JSON object.',
      fix: "Start with: step '{}' — every response's STEP line is template for your next call.",
      help: '{"help":"entry"}',
    };
  }
  // Collect ALL errors so we can pick the best one.
  const errors = [...Value.Errors(StepSchema, raw)];
  if (errors.length === 0) return { state: raw as StepRequest };
  // Prefer additionalProperties (extra fields) — tell them all at once.
  const ap = errors.find(e => e.keyword === 'additionalProperties');
  if (ap) {
    // Scope the list to the page that was ADDRESSED when there is one. The whole 60-field flat
    // schema is a wall of text that answers a question nobody asked — the caller wants the fields
    // THIS page reads, which `PAGE_FIELDS` already knows (same list the ownership error prints).
    const page =
      typeof (raw as Record<string, unknown>).page === 'string'
        ? canonicalPage((raw as Record<string, string>).page)
        : undefined;
    const schemaFields = Object.keys(StepSchema.properties);
    const pageFields =
      page !== undefined && page in PAGE_FIELDS
        ? (PAGE_FIELDS[page as StepPage] as readonly string[])
        : undefined;
    const refused = ap.params.additionalProperties ?? [];
    // A refused field that the addressed page's OWN allowlist names is a DECLARATION bug in this
    // CLI, not a bad payload: `PAGE_FIELDS` and `StepSchema.properties` are two independent lists
    // and a field has to appear in BOTH. Printing `PAGE_FIELDS` unfiltered used to name the
    // refused field in its own list of valid fields — `unknown field(s): why. Fix: Remove them.
    // Valid fields on \"prioritize\": …, why` — which tells the caller the payload is fine and
    // hides the second list entirely (8ahn4vmlef6uj32y85ns, cost one debug cycle). So: name the
    // missing declaration, and never list an undeclared field as valid.
    const undeclared = undeclaredFields(refused, pageFields ?? [], schemaFields);
    if (undeclared.length > 0) {
      const alsoUnknown = refused.filter(f => !undeclared.includes(f));
      return {
        valid: false,
        error: `guide-cli bug — missing declaration for: ${undeclared.join(', ')}.`,
        fix:
          `Your payload is fine — do NOT remove ${undeclared.join(', ')}. ` +
          `${undeclared.length === 1 ? 'It is' : 'They are'} listed under PAGE_FIELDS["${page}"] ` +
          'but absent from StepSchema.properties (both in src/step.ts); field must be declared ' +
          'in BOTH lists.' +
          (alsoUnknown.length > 0
            ? ` Separately, unknown field(s): ${alsoUnknown.join(', ')} — remove those.`
            : ''),
        help:
          page === undefined ? '{"help":"pages"}' : `{"help":"${page}"} = what this page is for.`,
      };
    }
    const extras = refused.join(', ') || '?';
    const forPage =
      pageFields !== undefined
        ? `Valid fields on "${page}": ${pageFields.filter(f => schemaFields.includes(f)).join(', ')} (plus ${SHARED_FIELDS.join(', ')}).`
        : `Valid fields: ${schemaFields.join(', ')}.`;
    return {
      valid: false,
      error: `unknown field(s): ${extras}.`,
      fix: `Remove them. ${forPage}`,
      // Points at the ADDRESSED page's own topic now. This used to stay on `pages` because not
      // every page name was a HELP_TOPICS key and a hint that answers `no help topic` is worse
      // than a generic one that resolves — that premise is retired: every page the router accepts
      // has a topic, and `step.test.ts` ("every registered page has a help topic") keeps it that
      // way. `pages` remains the fallback for a request that named no page at all.
      help: page === undefined ? '{"help":"pages"}' : `{"help":"${page}"} = what this page is for.`,
      example: page === undefined ? undefined : pageExample(page),
    };
  }
  const err = errors[0];
  const path = err.instancePath || err.schemaPath;
  const help = SCHEMA_HELP[path];
  if (err.keyword === 'required') {
    // Resolve `missing` against the object the error POINTS AT. Filtering against `raw` reported a
    // missing `acChecks[0].ac` as a missing top-level `ac`; obeying that advice then made the
    // filter empty, and the old `?? '?'` fallback shipped an error literally named `"?"`.
    const container = valueAtInstancePath(raw, err.instancePath);
    const present =
      container !== null && typeof container === 'object'
        ? (container as Record<string, unknown>)
        : {};
    const missing = err.params.requiredProperties?.filter((p: string) => !(p in present)) ?? [];
    const containerPath = renderInstancePath(err.instancePath);
    // Only nested containers get a shape hint: at the top level the "shape" is the whole flat
    // StepSchema, which is the page contract's job, not an error message's.
    const shape = err.instancePath ? shapeExample(err.schemaPath) : undefined;
    const entriesOf = /^(.*)\[\d+\]$/.exec(containerPath)?.[1];
    const hint = !shape
      ? ''
      : entriesOf
        ? ` — ${entriesOf} entries are ${shape}`
        : ` — ${containerPath} is ${shape}`;
    // No `?? '?'`: an error can never be NAMED by a fallback. If nothing is actually absent, say
    // what the validator said instead of inventing a field.
    if (missing.length === 0) {
      return {
        valid: false,
        error: `${containerPath || 'value'}: ${err.message}.${hint}`,
        fix: `Fix ${containerPath || 'the request'} to match what is required.`,
        help,
      };
    }
    const first = missing[0];
    const fullPath = renderInstancePath(`${err.instancePath}/${first}`);
    return {
      valid: false,
      error: hint ? `${fullPath} required${hint}` : `${fullPath} required.`,
      fix: containerPath
        ? `Add "${first}": <value> to ${containerPath}.`
        : `Add "${first}": <value> to fix. Send step '{}' to see what system expects next.`,
      help,
    };
  }
  if (err.keyword === 'type') {
    const field = renderInstancePath(err.instancePath) || 'value';
    // Name the SEPARATION in the first line. `evidence` (prose) and `acChecks` (one entry per
    // criterion) are two fields, and the brief that sends workers here reads as if they were one;
    // the generic refusal below said only "must be string", so the caller's cheapest next move was
    // to retype the array as prose and lose every per-AC check it had already done.
    if (field === 'evidence' && looksLikeAcChecks(valueAtInstancePath(raw, err.instancePath))) {
      return {
        valid: false,
        error: '"evidence" is prose; per-AC array goes in "acChecks".',
        fix:
          'MOVE array, do not retype it: "acChecks": <the array you just sent>, and make ' +
          '"evidence": "<what you verified, fresh, against NAMED artifact>" sentence.',
        help: '{"help":"complete"} = finish task with evidence + check + per-AC verification.',
      };
    }
    // Triage `task` is the id a "link" points at; there is no task-object form. Triage workers kept
    // sending `"task":{title,body,files}` beside `acs` (13 of 38 runs), and "must be string" sent
    // each one to help and back. Name the extract call that files a new task, with its fields.
    const page = (raw as Record<string, unknown>).page;
    const taskValue = valueAtInstancePath(raw, err.instancePath);
    if (
      field === 'task' &&
      typeof page === 'string' &&
      canonicalPage(page) === 'triage' &&
      typeof taskValue === 'object' &&
      taskValue !== null &&
      !Array.isArray(taskValue)
    ) {
      const message = (raw as Record<string, unknown>).message;
      const msg = typeof message === 'string' ? message : '<message id>';
      return {
        valid: false,
        error: '"task" on triage is existing task id (for "link"), not new task object.',
        fix:
          'New task = one "triage":"extract" call per AC, task fields flat: ' +
          `{"page":"triage","message":"${msg}","ac":1,"triage":"extract",` +
          '"ask":"<title + body>","verify":"<file + command>","summary":"<one line>",' +
          '"files":["<file read>"],"confirm":true}. ACs not recorded yet? Send "acs" without "task" first.',
        help: '{"help":"extract"} = per-AC fields.',
      };
    }
    return {
      valid: false,
      error: `"${field}" must be ${err.params.type}.`,
      fix:
        `Change "${field}" to a ${err.params.type}. Example: ` +
        (err.params.type === 'string'
          ? '"some value"'
          : err.params.type === 'integer' || err.params.type === 'number'
            ? '123'
            : err.params.type === 'boolean'
              ? 'true'
              : '[...]'),
      help,
    };
  }
  if (err.keyword === 'enum') {
    const values = err.params.allowedValues?.join(', ') ?? '?';
    const field = renderInstancePath(err.instancePath);
    // Name the offending VALUE, not just the key. The key-only wording ("duplicateAction" is not
    // valid.) reads as a schema/spelling problem in the FIELD NAME, so the caller goes hunting for
    // a typo that is not there — measured at one extra round trip. Same shape the hand-written
    // `triage`/`type` rejections already use.
    const value = JSON.stringify(valueAtInstancePath(raw, err.instancePath));
    return {
      valid: false,
      error: `"${field}": ${value} is not valid.`,
      fix: `Use one of: ${values}.`,
      help,
    };
  }
  return {
    valid: false,
    error: `${renderInstancePath(err.instancePath) || 'value'}: ${err.message}`,
    fix: 'Check value type and try again.',
    help,
  };
}

/** The envelope every page shares: which page is addressed, in which lane, and the meta-request
 *  for its docs. No runner consumes them as INPUT, so they are exempt from field ownership. */
const SHARED_FIELDS = ['page', 'role', 'help'] as const;

/**
 * Which request fields each page actually CONSUMES — the map that turns a wrong-page field into
 * an error instead of a silent drop.
 *
 * `StepSchema` is one flat object shared by every page, so a field that belongs to a DIFFERENT
 * page passed validation, was then never read by the runner, and finally vanished from the STEP
 * echo (each runner rebuilds that echo from its own key list) — the caller re-sent the echo as
 * instructed and lost the field for good. Measured on `complete` + `acVerdicts`: the completion
 * rejected as unverified with no hint that the evidence had been addressed to another page.
 *
 * Ownership is NOT aliasing: `acChecks` (a worker attesting what IT ran to verify a TASK's own
 * AC) and `acVerdicts` (triage recording which linked TASK covers a MESSAGE's AC) are two
 * deliberately separate gates, and accepting one for the other would let either be satisfied by
 * the other's payload. So a misaddressed field is refused by name, pointing at its real page.
 *
 * Every entry is a field the named runner reads. Deliberately absent, because NO runner reads
 * them: `move_children` and `researchSubtaskCreated` are declared in the schema and dead — they
 * are refused everywhere rather than listed under a page that would not act on them either.
 */
const PAGE_FIELDS = {
  'triage': [
    'message',
    'folder',
    'triage',
    'acs',
    'acsReplace',
    'ac',
    'resolved',
    'tasks',
    'type',
    'ask',
    'summary',
    'verify',
    'constraints',
    'tags',
    'tagDescriptions',
    'showTagDescriptions',
    'confirm',
    'no_work',
    'reason',
    'rule',
    'covered_by',
    'probe',
    'duplicateAction',
    'duplicateTarget',
    'files',
  ],
  'entry': ['allMessages', 'probe'],
  'chain': ['message', 'depth'],
  'retriage': ['message', 'messages', 'confirm'],
  'fulfillment': ['message', 'fulfilled', 'acVerdicts', 'gaps', 'reason', 'confirm', 'probe'],
  'capture': [
    'ask',
    'summary',
    'verify',
    'type',
    'tags',
    'tagDescriptions',
    'showTagDescriptions',
    'constraints',
    'confirm',
    'checkDuplicates',
    'ignoreDuplicates',
    'duplicateAction',
    'duplicateTarget',
    'followUpOf',
    'files',
  ],
  'start': ['task', 'verify', 'qualityReview', 'allMessages'],
  'work': ['task'],
  'split': ['task', 'parts', 'ask', 'summary', 'verify', 'researchGate'],
  'complete': [
    'task',
    'evidence',
    'check',
    'acChecks',
    'acCoverage',
    'acDecisions',
    'subtreeOwned',
    'userEffect',
    'acknowledgeReview',
    'request',
    'guides',
    'files',
    'allMessages',
  ],
  'answer': ['task', 'question', 'answer'],
  'question': [
    'task',
    'ask',
    'confirmAcs',
    'unclear',
    'verify',
    'summary',
    'question',
    'move_to',
    'settled',
    'evidence',
    'acknowledge',
    'topicId',
    'escalate',
  ],
  'note': ['task', 'ask', 'answer', 'noteId', 'acknowledge', 'confirm'],
  'discovery': ['task', 'text', 'ruling'],
  'state': ['task', 'to', 'fromUser'],
  'reject': ['task', 'acGaps', 'reason'],
  'session-status': [],
  'next': [],
  'extend': ['task', 'ask', 'summary', 'verify', 'acs', 'finding'],
  'enrich': ['task', 'note', 'fromUser', 'premise', 'files'],
  'show': ['task', 'retiredNotes'],
  'writes': ['actor'],
  'progress': ['task', 'text'],
  'handoff': ['task', 'text', 'files'],
  'moment': ['task', 'at'],
  'lane-rules': ['role'],
  'defer': ['task', 'until', 'on', 'reason', 'next', 'clear'],
  'recipe': [
    'task',
    'op',
    'recipe',
    'expect',
    'trial',
    'pin',
    'retire',
    'revert',
    'reason',
    'uses',
    'reuse',
  ],
  'learn': ['task', 'op', 'recipe', 'trial', 'reason', 'uses'],
  'guides': ['task'],
  'parallel': ['task', 'repair', 'impossible', 'recipe', 'reason', 'project'],
  'ingest': ['task', 'source', 'proposals', 'approve', 'dismiss', 'fromUser'],
  'research': ['task', 'question', 'context', 'skills', 'id', 'answer', 'failed', 'timedOut'],
  'park': ['task', 'text', 'kind'],
  'findings': [
    'approve',
    'dismiss',
    'disapprove',
    'hold',
    'unhold',
    'edit',
    'text',
    'note',
    'reason',
    'autoaccept',
    'policy',
    'fromUser',
  ],
  'inbox': ['edit', 'text', 'takeover', 'release', 'delete', 'confirm', 'fromUser'],
  'ac': ['task', 'acChecks'],
  'revise': [
    'task',
    'body',
    'title',
    'summary',
    'verify',
    'tags',
    'acs',
    'acDrops',
    'files',
    'confirm',
  ],
  'delete': ['task', 'confirm'],
  'delete-context': ['context', 'confirm'],
  'supersede-context': ['context', 'to', 'clear'],
  'correct-context': ['context', 'to', 'clear'],
  'correct-note': ['task', 'note', 'text'],
  'supersede-note': ['task', 'note', 'to', 'clear'],
  'delete-note': ['task', 'note', 'confirm'],
  'retract-answer': ['task', 'question', 'to', 'evidence'],
  'link-context': ['task', 'context', 'clear'],
  'context': ['query', 'task', 'view', 'limit'],
  'topic': [
    'tag',
    'text',
    'rule',
    'topicId',
    'clear',
    'confirm',
    'task',
    'tags',
    'tagDescriptions',
    'topicIds',
    'mergeWith',
    'distinct',
    'splitInto',
  ],
  'questions': ['question'],
  'expiring': ['limit'],
  'skills': [
    'tags',
    'search',
    'all',
    'only',
    'catalog',
    'tagged',
    'meanings',
    'tagDescriptions',
    'untagged',
    'fileTagTask',
  ],
  'archive-done': ['confirm'],
  'interrupt': ['task'],
  'move': ['task', 'parent', 'confirm'],
  'move-folder': ['task', 'message', 'folder', 'confirm', 'fromUser'],
  'merge': ['task', 'to', 'confirm', 'separate', 'why'],
  'group': ['parent', 'children', 'confirm', 'ask', 'summary'],
  'order': [],
  'prioritize': ['task', 'before', 'after', 'first', 'clear', 'why'],
  'depends': ['task', 'on', 'clear'],
  'reorder': ['task', 'position', 'confirm'],
  'search': ['query'],
  'retag': ['message', 'tag', 'tasks', 'tagDescriptions'],
  'tag-alias': ['tag', 'add', 'remove'],
  'rename-tag': ['from', 'to'],
  'batch': ['task', 'template', 'targets', 'confirm'],
  'thoughts': ['query', 'limit'],
} as const satisfies Record<string, readonly (keyof StepState)[]>;

type StepPage = keyof typeof PAGE_FIELDS;

/** Page spellings that are the SAME flow — `no-work` renders `triage`, and
 *  `all-clear` is the router's own echo — so ownership (and the page an error names) is stated
 *  once, on the page that owns the runner. */
function canonicalPage(page: string): string {
  if (TRIAGE_PAGES.has(page)) return 'triage';
  if (page === 'all-clear') return 'entry';
  return page;
}

/**
 * A COMPLETE, copy-pasteable payload for the pages a worker reaches for when FILING incidental
 * work — every required field present, including the confirmation flag, with obviously-fill-me
 * values rather than placeholder prose.
 *
 * Measured cost of not having this (1sa8xjfoixn96ox2850g): filing one discovered follow-up took
 * FOUR rejected round trips — an unknown field name, then field names owned by another page, then
 * a screen that listed what the page is for without showing the shape it wants, then a
 * `"confirm":true` nobody had mentioned. A worker under time pressure skips filing at that price,
 * which defeats asking every worker to file what got in its way.
 *
 * It lives beside `PAGE_FIELDS` and is keyed by the same `StepPage` on purpose: the map that
 * knows which fields a page reads is the map that produces the example, so a field renamed in one
 * cannot silently outlive the other. The round-trip test (`step.test.ts`, "the first rejection's
 * example is accepted as-is") feeds the printed example straight back in and asserts the task is
 * FILED — an example carrying a field its page no longer accepts fails ownership validation and
 * that test goes red.
 *
 * Only pages on the filing path are listed. `pageExample` returns undefined for the rest, which
 * leaves their errors exactly as they were.
 */
const PAGE_EXAMPLES = {
  capture: {
    page: 'capture',
    ask: 'REPLACE ME - what should change, one sentence',
    verify: 'REPLACE ME - observable state that proves it is done',
    summary: 'REPLACE ME - title, about ten words',
    confirm: true,
  },
  enrich: {
    page: 'enrich',
    task: 'REPLACE-ME-task-id',
    note: 'REPLACE ME - what happened, concrete enough to act on',
  },
} as const satisfies Partial<Record<StepPage, Record<string, unknown>>>;

/** The ready-to-send example line for a page, or undefined for a page with no example. */
function pageExample(page: string): string | undefined {
  const canonical = canonicalPage(page);
  if (!(canonical in PAGE_EXAMPLES)) return undefined;
  const example = PAGE_EXAMPLES[canonical as keyof typeof PAGE_EXAMPLES];
  return `Ready to send (replace REPLACE ME values, keep every field): ${JSON.stringify(example)}`;
}

/** The page(s) that DO read a field — what a misaddressed field's error points the caller at. */
function pagesOwningField(field: string): StepPage[] {
  return (Object.keys(PAGE_FIELDS) as StepPage[]).filter(p =>
    (PAGE_FIELDS[p] as readonly string[]).includes(field),
  );
}

/**
 * Fields that mean the SAME THING under two names, so a rejection can offer the rename instead of
 * sending the caller to another page. Deliberately tiny and derived from what the runners actually
 * write, not from a thesaurus:
 *   · `capture`/`triage` write `state.ask` into `task.title` — which `revise` calls `body`. So
 *     `body` and `ask` are one field under two names, in both directions.
 *   · A caller who types `title` means the short one-liner, and that is `summary` everywhere except
 *     `revise`, where `title` survives only as the deprecated alias for `body`.
 * Measured cost of not having this (note dx04ba45): `title`/`body` sent to `triage` were answered
 * with "send each to the page that owns it", pointing at `revise` — a page the caller did not want
 * — while `summary` and `ask` sat unmentioned in the accepted list on screen. One round trip.
 * Candidates are tried in order; only one the CURRENT page accepts is ever named.
 */
const FIELD_SYNONYMS: Record<string, readonly string[]> = {
  title: ['summary'],
  body: ['ask'],
  ask: ['body'],
};

/** The name THIS page uses for a field it rejected, if it has one. */
function synonymOnPage(field: string, accepted: readonly string[]): string | undefined {
  return FIELD_SYNONYMS[field]?.find(candidate => accepted.includes(candidate));
}

/** Refuse a field the addressed page does not consume, naming the page that does. Pages this map
 *  does not cover, and a request with no `page` at all (the router dispatches ON these fields),
 *  are left alone. */
function validatePageFields(
  state: StepState,
): undefined | { valid: false; error: string; fix: string; help?: string; example?: string } {
  const page = state.page;
  if (page === undefined) return undefined;
  const canonical = canonicalPage(page);
  if (!(canonical in PAGE_FIELDS)) return undefined;
  const accepted = PAGE_FIELDS[canonical as StepPage] as readonly string[];
  const allowed = new Set<string>([...SHARED_FIELDS, ...accepted]);
  const offenders = Object.keys(state).filter(
    f => (state as Record<string, unknown>)[f] !== undefined && !allowed.has(f),
  );
  if (offenders.length === 0) return undefined;
  // A rename this page can absorb comes FIRST, everywhere it appears. The other-page attribution
  // is still printed, demoted to a parenthetical, because it is true and occasionally the answer.
  const renames = offenders
    .map(f => [f, synonymOnPage(f, accepted)] as const)
    .filter((pair): pair is readonly [string, string] => pair[1] !== undefined);
  const named = offenders.map(f => {
    const synonym = synonymOnPage(f, accepted);
    const owners = pagesOwningField(f);
    const attribution =
      owners.length === 0
        ? 'no page reads it'
        : `belongs to ${owners.map(o => `"${o}"`).join(' / ')}`;
    if (synonym === undefined) return `"${f}" (${attribution})`;
    // Once the rename is on offer the owner list is trivia; a field read by half the pages would
    // bury the one thing the caller needs to do.
    return owners.length > 2
      ? `"${f}" — on this page it is called "${synonym}"`
      : `"${f}" — on this page it is called "${synonym}" ("${f}" ${attribution})`;
  });
  const one = offenders.length === 1;
  // A field whose NAME IS the page's name is the papercut every worker tries FIRST: `note` is
  // both a page and a field, and the page called `note` does not read it. The attribution was
  // already in the message, but as a parenthetical — a worker scanning the first line saw only
  // "does not accept" and went looking for help instead of sending the prose to `enrich`
  // (task 7wicrt9oolgg460evd71). Lead with the call that works; the rest of the message is
  // unchanged, so nothing that was true stops being printed.
  const selfNamed = offenders.find(f => f === canonical);
  const selfOwner =
    selfNamed === undefined
      ? undefined
      : pagesOwningField(selfNamed).find(owner => owner !== canonical);
  const lead =
    selfOwner === undefined ? '' : `{"page":"${selfOwner}"} is call you want for "${selfNamed}" — `;
  const leftovers = offenders.filter(f => synonymOnPage(f, accepted) === undefined);
  const renameFix =
    renames.length === 0
      ? ''
      : `Rename ${renames.map(([f, s]) => `"${f}" to "${s}"`).join(' and ')} — same meaning, that is just what "${canonical}" calls ${renames.length === 1 ? 'it' : 'them'}. `;
  const dropFix =
    leftovers.length === 0
      ? ''
      : `Drop ${leftovers.map(f => `"${f}"`).join(', ')} from this call, or send ${
          leftovers.length === 1 ? 'it' : 'each'
        } to page that owns it. `;
  return {
    valid: false,
    error: `${lead}the "${page}" page does not accept ${named.join(', ')} — ${
      one ? 'it was' : 'they were'
    } never read here, so nothing you put in ${one ? 'it' : 'them'} counts.`,
    fix:
      renameFix +
      dropFix +
      `"${canonical}" accepts: ${accepted.length > 0 ? accepted.join(', ') : '(no page-specific fields)'} (plus ${SHARED_FIELDS.join(', ')}).`,
    help: `{"help":"${canonical}"} = what this page is for.`,
    example: pageExample(canonical),
  };
}

const TRIAGE_VALUES = new Set(['done', 'extract', 'link']);
/** Cosine-similarity floor for `capture`'s semantic duplicate gate (embedding, not title text).
 * Calibrated against real query-vs-stored-embedding pairs — the query is embed(ask) alone (what
 * `capture` has before a task exists) compared against a candidate's STORED embedding, which is
 * `embeddingText(title|summary|tags)` (what `insertTask` actually writes), matching production
 * exactly rather than a title-vs-title approximation: two independently-worded restatements of the
 * SAME ArkType-gate fact scored 0.735, a typo-only title reword scored 0.753, while two tasks in
 * the same problem area but genuinely different asks scored 0.43 and unrelated tasks scored ~0.
 * 0.68 sits comfortably above the same-area-different-task band and just below confirmed
 * same-fact rewordings. */
const SEMANTIC_DUPLICATE_THRESHOLD = 0.68;
const TYPE_TO_STATE: Record<string, TaskState> = {
  task: 'open',
  feedback: 'feedback',
};
/** Semantic state words for the `state` page's `to` field — never internal enum spellings.
 * No 'question' — questions are embedded (`{"page":"question",...}`); a task with an unanswered
 * question is non-actionable by derivation, not by state. */
const TO_STATE: Record<string, TaskState> = {
  'open': 'open',
  'in-progress': 'in_progress',
  'done': 'done',
  'feedback': 'feedback',
  'archive': 'archived',
};
/** The words `state` will actually SET. `done` stays a KEY of `TO_STATE` above — dropping it
 * would send `"to":"done"` into the generic "must be one of" list, and the whole point is that
 * the word resolves to a specific refusal naming {"page":"complete"}. It is simply not settable
 * here: closing a task is the completion gate's job (evidence + per-AC verification + an EXECUTED
 * check), and a page that flips the state word instead walks around all of it. */
const SETTABLE_STATES = Object.keys(TO_STATE).filter(word => word !== 'done');
const STATE_HELP = `{"help":"state"} = settable states: ${SETTABLE_STATES.join(', ')}. "done" is set by {"page":"complete"} (it runs check); questions are embedded — use {"page":"question"}.`;

/**
 * The line printed ABOVE the `STEP {` line of `work` and `show` when a live note declares the work
 * done (see `noteDeclaresJustClose`). Below the preamble it was always read second: on
 * ix7bruuphc52lsdbp2gb every worker obeyed the page before reaching the note that forbade reading it.
 */
function justCloseLines(notes: string | undefined): string[] {
  const note = justCloseNote(notes);
  return note
    ? [`CLOSE ONLY — note [${note.id}] says the work is done; act on it first: ${note.text}`]
    : [];
}

/** The `STEP {...}` line every response leads with — the next request's exact template. */
function stepLine(state: Record<string, unknown>): string {
  return `STEP ${JSON.stringify(state)}`;
}

/**
 * A payload the caller should send NEXT, on its own clearly-labelled line.
 *
 * THE RULE, stated once here so every page that grows a gate inherits it: THE `STEP` LINE IS AN
 * ECHO OF WHAT WAS RECEIVED, and any suggested replacement payload belongs here instead of being
 * written back over that echo. The echo is the canonical replay of the call — the protocol
 * positively encourages copying it into a work log or a completion check — so a gate that edits
 * it makes the page assert something false about the caller's own payload. Both instances this
 * fix came from were live and measured:
 *
 *  - every confirm gate printed `"confirm":true` into the echo of a payload that carried no
 *    confirm and then said "send as-is (it carries confirm:true)". Read together those say "your
 *    payload already has it, resend unchanged" — and resending unchanged previews again forever,
 *    because the gate reads the ACTUAL `state.confirm` (two wasted round trips, 2026-08-30).
 *  - `link-context`'s superseded-row refusal swapped the requested context id for the live
 *    substitute it walked to. That is worse than a lie about a boolean: the work log then records
 *    citing the LIVE row when the RETIRED one was reached for, destroying the one piece of
 *    evidence the whole supersession mechanism exists to surface (2026-08-31).
 *
 * Carrying state a page legitimately accumulated across a multi-call flow (triage's `acs`) is not
 * this — that field WAS received, one call earlier. The ban is on a field the caller never sent,
 * or a value they never sent it with.
 */
function resendLine(next: Record<string, unknown>): string {
  return `Re-send: ${JSON.stringify(next)}`;
}

function fencedMessage(m: MessageRecord): string {
  const ctx =
    m.context && m.context.length > 0
      ? `\n[context: ${m.context.length} attached selection(s)]`
      : '';
  return [
    `───── message begin (msg:${shortId(m.id)}) ─────`,
    m.text,
    `───── message end (msg:${shortId(m.id)}) ─────${ctx}`,
  ].join('\n');
}

/** "Steps performed" audit line — renders which answers the state already carries. */
function performed(state: StepState, fields: (keyof StepState)[]): string {
  const done = fields.filter(f => state[f] !== undefined && state[f] !== '');
  return done.length === 0
    ? 'Steps performed: (none yet)'
    : `Steps performed: ${done.join(' ✓, ')} ✓`;
}

function normalizeList(value: string | string[] | undefined): string[] {
  if (value === undefined) return [];
  const parts = Array.isArray(value) ? value : value.split(/[\s,]+/);
  return parts.map(p => p.trim()).filter(Boolean);
}

/**
 * One `  <short-id>  [<state>] <text>` listing row — printing the state SELECTION experiences,
 * never the raw stored one, and the title through `orderText` (one line, at most 100 characters,
 * preferring the task's `summary`) rather than raw. Raw was a whole filing per row on all 19
 * pages that render this layout; `orderText` and not `clampVerdict` because clampVerdict TRIMS,
 * which would eat both the two-space indent below and the extra two spaces the nested callers
 * (`chain`'s linked tasks, `search`'s exact-match row) put in front of it.
 *
 * `effective` is REQUIRED (not defaulted) on purpose. This row used to interpolate `t.state`, but
 * blockedness is DERIVED and never stored (`db/tasks.ts` `isBlocked` / `effectiveState`, whose own
 * docblock says a stored copy "would go stale the instant a blocker is lifted"), so a
 * dependency-blocked task AND a parent with unfinished children both printed `[open]` in every
 * listing. Measured 2026-08-30: `search` was asked whether a task was still blocked, answered
 * `[open]`, and that was no evidence — it prints `[open]` either way — so settling it took a WRITE
 * page (`depends ... "clear":true`) used as a read probe. A default here would silently
 * reintroduce that for any caller that forgot the map, so the compiler asks instead: get the value
 * from `effectiveStatesFor(db, rows)` — the states of exactly the rows being printed.
 */
function taskRow(t: TaskRecord, effective: EffectiveTaskState): string {
  return `  ${shortId(t.id)}  [${effective}] ${orderText(t)}`;
}

/** The state to PRINT for one row against a map built by `effectiveStatesFor`. A task missing from
 * the map (deleted between the two reads) falls back to its own derived state rather than
 * vanishing. Split out of `taskRowFrom` because the listings that do NOT use `taskRow`'s layout
 * (quoted titles, `↳` gutters, the `show` meta line) still owe the same derived answer. */
function shownState(t: TaskRecord, states: Map<string, EffectiveTaskState>): EffectiveTaskState {
  return states.get(t.id.toString()) ?? effectiveState(t);
}

/** `taskRow` for one task against a map built by `effectiveStatesFor`. */
function taskRowFrom(t: TaskRecord, states: Map<string, EffectiveTaskState>): string {
  return taskRow(t, shownState(t, states));
}

/** The subtasks a brief shows as the task's context. USER (msg n9b6vi9bizns6bxt9ye7): a finding is
 * not task context — it is a child task run on its own, so the parent's brief leaves it out. `show`
 * still lists every child. */
function contextChildren(children: TaskRecord[]): TaskRecord[] {
  return children.filter(c => !c.finding);
}

/** First line of a message, short enough to read at a glance — the notice points AT the message,
 * it does not replace reading it. */
function clampNotice(text: string): string {
  const firstLine = text.split('\n')[0].trim();
  return firstLine.length > 120 ? `${firstLine.slice(0, 117)}...` : firstLine;
}

/**
 * Ring the harness's doorbell so the notice reaches the running agent on its NEXT TOOL CALL
 * (`guide push-notice`), instead of waiting for it to open a step page — the file is the cheap
 * flag the hook polls (see `changeBellPath`). No project root means the mem engine / a test run:
 * there is no harness listening, and the page-level flush is the only channel.
 */
function ringChangeBellForProject(): void {
  const root = process.env.GUIDE_PROJECT_ROOT;
  if (root) ringChangeBell(root);
}

/**
 * Tell the agent EXECUTING this task that it just changed under it — the delivery channel for
 * parallel work (msgs z895m22y + 6067yqgj: "if we update a task agent is working on, THEN we
 * notify the agent"). Two conditions, both required:
 * - the task is `in_progress`, i.e. somebody is mid-flight with the OLD wording. An open task has
 *   no agent to tell; it is simply read when it is started.
 * - the writer is the PARALLEL lane, and says so. Only a writer that is demonstrably NOT the agent
 *   holding the task has news for it: the triage pages (which pass `'triage'` explicitly — they
 *   ARE the triage lane whatever the caller put in `role`) and any caller that identifies itself
 *   with `"role":"triage"`.
 *
 * A caller that names no lane is treated as the HOLDER, not as a stranger. That default is the fix
 * for a measured misfire: the worker executing a task enriched its own task, and the notice told
 * it that its task had changed under it and to treat the run as a restart — quoting back the note
 * it had just written — while `pending_review` (set right here, same trigger) then refused its own
 * `complete` until it acknowledged its own note. A self-write is never news. The triage lane is
 * contractually required to send `"role":"triage"` on every call, so the lane with something to
 * say always identifies itself; the ambiguous, unlabelled caller is the one that must stay quiet.
 *
 * The notice is one-shot on the record and rings the harness doorbell, so it reaches the worker on
 * its next tool call (push) or its next step page (fallback) — never by killing and restarting it.
 */
async function notifyRunningAgent(
  db: Surreal,
  task: TaskRecord,
  state: StepState,
  notice: string,
  /** The lane that wrote the change. Defaults to what the caller declared in `role`; the triage
   *  pages pass `'triage'` because the page itself, not the field, proves the lane. */
  lane: StepState['role'] = state.role,
  /**
   * Send the notice even though the caller named no lane. The USER is the caller this exists for:
   * they are not a lane and never will be, so the holder-shaped default above would swallow the
   * one write that is never a self-write — context the user adds to a task mid-flight (see
   * `StepState.fromUser`).
   */
  forceNotify = false,
  /**
   * Also set `pending_review`, the sticky gate that makes `complete` demand `acknowledgeReview`.
   * TRUE for every write that CHANGED the task — a new AC, a revision, a note the holder has not
   * read — because there the holder really does owe a reconcile.
   *
   * FALSE for a notice about a call that was REFUSED and wrote nothing (the non-holder park
   * guard). Nothing changed, so there is nothing to reconcile against, and the sticky flag would
   * charge the holder an extra `acknowledgeReview` round-trip for a stranger's rejected payload —
   * measured in guide-cli on task 9k83sgv4adfljkyezuta, where a refusal's own notice set
   * `pending_review` on the holder's task and its next `complete` was refused by a second gate it
   * had not been told about.
   */
  sticky = true,
): Promise<void> {
  if (task.state !== 'in_progress') return;
  if (!forceNotify && lane !== 'triage') return;
  await stampChangeNotice(db, task.id, notice);
  if (!sticky) {
    ringChangeBellForProject();
    return;
  }
  // Sticky counterpart to the one-shot notice above: `change_notice` clears the instant it is
  // displayed, so a worker that never re-reads `work`/`start` before calling `complete` could
  // still slide a stale run through. `pending_review` survives every read and is a hard gate on
  // `complete` (see runComplete) until the worker explicitly reconciles — see TaskRecord.pending_review.
  await updateTaskFields(db, task.id, { pending_review: true });
  ringChangeBellForProject();
}

/**
 * Show — and consume — the parallel-work notice on a task the agent is reading or writing right
 * now (see `TaskRecord.change_notice`). This is the FALLBACK behind the push: it only has anything
 * left to print when no harness delivered it first. Printed at the TOP of the page, before the
 * task itself, because it can invalidate everything under it; cleared in the same call so a second
 * read is silent. Pages that show a task call this first.
 */
async function flushChangeNotice(db: Surreal, id: TaskRecord['id']): Promise<void> {
  const notice = await takeChangeNotice(db, id);
  if (notice === '') return;
  const sid = shortId(id);
  console.log('⚠ CHANGED WHILE YOU WORKED IT — shown once, act on it before continuing:');
  for (const line of notice.split('\n')) console.log(`  ${line}`);
  // Receiving it silently is not enough (msg 0b1l5rqlwtixwsvb9yng: the worker "adjusts ACs or
  // actions it is doing or thoughts"), so the notice names the two writes that make the
  // adjustment visible to the user and the validator.
  console.log(
    `  Reconcile before your next edit: add any criterion it implies ({"page":"revise","task":"${sid}","acs":["..."]}) ` +
      `and log what it changes in your plan ({"page":"progress","task":"${sid}","text":"[decision] ..."}).`,
  );
  console.log('');
}

/**
 * The STICKY counterpart to `flushChangeNotice` — printed every time (never consumed), on every
 * page that shows this task, for as long as `pending_review` stands. `complete` refuses to reach
 * `done` while it is set (see runComplete); this line is the reminder that follows the worker
 * there even if it never re-reads `work`/`start` after the one-shot notice fired.
 */
function pendingReviewLine(task: TaskRecord, sid: string): void {
  if (!task.pending_review) return;
  console.log(
    '⚠ PENDING REVIEW — this task changed while in-progress; complete refuses "done" until reconciled: ' +
      `{"page":"complete","task":"${sid}","acknowledgeReview":true,...}`,
  );
  console.log('');
}

/**
 * THE OBSTACLE PROMPT — printed as the last thing a worker reads on its way out of EITHER lane.
 *
 * User directive (msg 4n6t20rkltnu7dx9ejtz, verbatim): "if any agnt - be that worker or triage,
 * faces an issue, it must be logged as a task to work on". The agent docs now carry the rule
 * (`agents/guide-worker.md`, `agents/guide-triage-worker.md`), but prose in an agent doc is the
 * same medium those agents already skipped — the session that produced this directive reported
 * four obstacles in prose and filed NONE of them (a browsebot-cli flag silently eating a negative
 * wheel delta, browsebot-cli eval dying at exit 137 on long arguments, guide-cli having no
 * dx_notes edit affordance, thousands of unmeasured type errors in this very package). All four
 * had to be filed by hand afterwards. That is the cost this prompt removes.
 *
 * ADVISORY, NOT A GATE — deliberately, and this is the one design decision on this page worth
 * defending:
 *   · The repo's real gates refuse on something they can MEASURE. `hooks/task-guard.sh` denies a
 *     worker spawn whose prompt carries no task id; `complete` refuses without a check that exits
 *     0. "Did you hit an obstacle?" is not measurable from outside the agent — a gate could only
 *     demand a self-declaration.
 *   · A demanded self-declaration is exactly the failure the per-AC block below documents in its
 *     own words: echoing the cheapest passing value became the move, and "done" kept meaning
 *     "assumed done". `"obstacles":"none"` would become that move here, and it is WORSE than
 *     silence: it launders an unfiled obstacle into a recorded attestation that one did not exist.
 *   · A refusal would also have to fire before `runCheck`/`completeTask` (or double-write), so
 *     every completion would re-run its check to pay for an occasional obstacle — a permanent tax
 *     with a trap at the end of it, on the one page a finished worker cannot get past.
 * So this asks, names the two verbs, and never blocks. It is a notification, never a gate — the
 * same stance `hooks/lifecycle.sh` documents for itself, and for the same reason: it must keep
 * working when the tracker is degraded rather than trapping every worker in the building.
 *
 * Printed at most ONCE per request (the flag is reset per `runStep` call, since one process may
 * serve several chained requests), because a page that ends by routing onward — the triage `done`
 * verdict falls through to `runRouter` — would otherwise print it twice.
 */
let obstaclePromptPrinted = false;
export function printObstaclePrompt(): void {
  if (obstaclePromptPrinted) return;
  obstaclePromptPrinted = true;
  console.log('');
  console.log('BEFORE YOU RETURN — what got in your way? Tooling trap, misleading');
  console.log('error, flaky infrastructure, blocked path, or anything you found and');
  console.log('cannot fix in scope: FILE it as tracked work. Saying it only in your final');
  console.log('message does NOT count — that message is read once and gone, and an');
  console.log('intermediate one never reaches parent at all.');
  console.log(
    '  Fits existing task (preferred): {"page":"enrich","task":"<id>","note":"<what happened, how to reproduce, what it cost>"}',
  );
  console.log(
    '  Nothing can carry it:              {"page":"capture","ask":"...","verify":"...","summary":"...","confirm":true}',
  );
  console.log(
    '  FOLLOW-UP PROBLEMS ONLY go through capture, not {"page":"extend"} / {"page":"split"}: on a task you just',
  );
  console.log(
    '  finished, a new child blocks its completion. capture files at ROOT. (Per-item work of the ask itself',
  );
  console.log('  belongs in child tasks filed at start — this is not a ban on children.)');
  console.log('Nothing got in your way? Then there is nothing to file — return.');
}

/**
 * Three-part error prompt: what's wrong, how to fix (with example), where to look for help.
 * Every user-facing error in the protocol should use this, never a bare string.
 */
/**
 * The refusal triage and capture share for a `files` entry that is not a file under the project
 * root: the task is being filed against another folder's code (`fjnij8v89hh6c57c0b8u`). Undefined
 * when every entry is under the root.
 */
function filesOutsideRootRefusal(
  state: Record<string, unknown>,
  files: readonly string[] | undefined,
): number | undefined {
  const root = stepProjectRoot();
  const bad = filesNotUnderRoot(root, files ?? []);
  if (bad.length === 0) return undefined;
  return promptError(
    state,
    `"files" names ${bad.map(f => `\`${f}\``).join(', ')} — not a file under this project's root ${root}. Nothing was written.`,
    `This tracker's tasks are about code under ${root}. Read the code there and list the files you read; ` +
      'drop paths from another project (parent CLAUDE.md rules describe tools, not this project).',
  );
}

/** Longest `summary` a filing page accepts — the board paints it as the card's one bold line. */
export const SUMMARY_MAX = 220;

/**
 * USER REPORT (msg ibuhz1qi3gg43918u7ha): `summary` filed as multi-paragraph prose turned card
 * titles into an unreadable bold wall. Every filing page refuses it through here, before writing,
 * so the wording stays identical.
 */
function summaryRefusal(
  state: Record<string, unknown>,
  summary: string | undefined,
  fallback?: { field: string; text: string },
): number | undefined {
  // No summary sent: the page heads the card with `fallback` instead (extend/split use the body),
  // so a long body must not slip past as the heading (msg 10f668lpfrj8tyzfw1cw).
  const heading = summary ?? fallback?.text;
  if (heading === undefined) return undefined;
  const multiLine = /[\r\n]/.test(heading);
  if (!multiLine && heading.length <= SUMMARY_MAX) return undefined;
  const problem = multiLine
    ? 'has a line break'
    : `is ${heading.length} chars (max ${SUMMARY_MAX})`;
  return promptError(
    state,
    summary === undefined
      ? `No "summary" sent, so the card heading falls back to "${fallback!.field}", which ${problem}. Nothing was written.`
      : `"summary" ${problem}. Nothing was written.`,
    '"summary" is the short one-line title (~10 words) the board shows as the card heading. ' +
      (summary === undefined
        ? `Keep the long text in "${fallback!.field}" — the task body, which workers read as context — and add a short "summary".`
        : 'Put the long text in "ask" — the task body, which workers read as context.'),
  );
}

function promptError(
  state: Record<string, unknown>,
  error: string,
  fix: string,
  help?: string,
  example?: string,
): number {
  console.log(stepLine(state));
  console.log('');
  console.log(`⚠ ${error}`);
  console.log(`  Fix: ${fix}`);
  // Before `help`, because a complete payload the caller can send back costs zero round trips
  // while a help topic costs one.
  if (example) console.log(`  ${example}`);
  if (help) console.log(`  ${help}`);
  return 1;
}

/**
 * The one refusal every door that can set `in_progress` shares: a task carrying an unresolved
 * embedded question is skipped until it resolves, so `start`'s ban has to hold on `state` and
 * `interrupt` too — a ban a different page can walk around is not a ban (same reasoning as
 * one-at-a-time). Kept as a single wording so the two ways out read identically everywhere: the
 * USER's answer for a genuine preference, or a worker's evidence-backed settlement for a question
 * the tracker or the code already determines (that half used not to exist, which is why the
 * wording here used to say the user was the only way out).
 */
function parkedRefusal(state: Record<string, unknown>, sid: string): number {
  return promptError(
    state,
    `${sid} has unresolved question(s) — it is non-actionable until they resolve.`,
    `If it is genuine USER decision, answer first: {"page":"answer","task":"${sid}","question":"<id shown in questions block>","answer":"<their words>"}. If recorded evidence or code ALREADY determines it, settle it yourself: {"page":"question","task":"${sid}","question":"<id>","settled":"<what evidence determines>","evidence":"<what determined it>"}.`,
    '{"help":"question"} = park / move / revise / settle · {"help":"answer"} = record user\'s answer.',
  );
}

/**
 * "Not found" names the store it searched. A worker shell pins `GUIDE_DB_DIR` to its own folder, so
 * a read aimed at another folder's tracker with `GUIDE_PROJECT_ROOT` alone searched the worker's
 * store and read as "the task is gone" (2026-10-01, task f4ido35wuyf63rogmyug).
 */
function taskNotFound(ref: string): string {
  return `task "${ref}" not found in the tracker at ${stepProjectRoot()}.`;
}
const OTHER_FOLDER_HINT =
  'Task in another folder: run with GUIDE_DB_DIR=<that folder> — it picks the store, GUIDE_PROJECT_ROOT alone does not.';

/** Resolves a `task` field (short id, `task:` prefix ok) or falls back to the active task. */
async function resolveTask(
  db: Surreal,
  ref: string | undefined,
): Promise<{ error?: string; task?: TaskRecord }> {
  if (ref !== undefined) {
    const task = await findTaskByShortId(db, ref.replace(/^task:/, ''));
    return task
      ? { task }
      : {
          error: `${taskNotFound(ref)} Send {"task":"<short-id>"} with correct id. ${OTHER_FOLDER_HINT}`,
        };
  }
  const active = await activeTask(db);
  return active
    ? { task: active }
    : { error: 'add "task": "<short-id>" — no task given and none is in-progress.' };
}

// ─── triage flow (message → ACs → one task per AC) ──────────────────────────
//
// AC-FIRST, ONE MESSAGE AT A TIME (spec msg lgoneql0): the agent first submits the acceptance
// criteria the message implies (`"acs": [...]`, derived from the message alone or its chain —
// {"page":"chain"} travels it), then resolves EVERY AC with a task (extract new / link existing)
// before "done" is accepted. Blind verdicts are impossible: every write requires the message id
// pinned, which only comes from having been shown the page.

/** Render the no-work confirmation page for a zero-work claim. Reusable: both for fresh claims
 * (acs: [] first time) and for unpinned claims (auto-pinned to the current oldest message). */
async function noWorkPage(db: Surreal, msg: MessageRecord, sid: string): Promise<number> {
  console.log(stepLine({ page: 'no-work', message: sid, acs: [], triage: 'done', no_work: true }));
  console.log('');
  console.log(`Step: no-work — msg:${sid} implies ZERO work (no ACs derivable).`);
  if (msg.prev) {
    const prev = await findMessageByShortId(db, shortId(msg.prev));
    if (prev) {
      const prevLinked = await getTasksLinkingMessage(db, prev.id);
      const prevStates = await effectiveStatesFor(db, prevLinked);
      console.log('');
      console.log('Previous message (context this one may gain):');
      console.log(fencedMessage(prev));
      console.log(
        prevLinked.length === 0
          ? '  its linked tasks: (none)'
          : `  its linked tasks:\n${prevLinked.map(t => `  ${taskRowFrom(t, prevStates)}`).join('\n')}`,
      );
      console.log('Deeper: {"page":"chain","depth":3}');
    }
  }
  console.log('');
  console.log('Send line below (copy-paste) to COMMIT zero-work verdict, with "reason"');
  console.log('replaced by WHY this message owes no outcome — it is required, and it is the only');
  console.log('thing that will distinguish this message from one destroyed without triage:');
  console.log('');
  console.log(
    `  {"page":"no-work","message":"${sid}","acs":[],"triage":"done","no_work":true,"reason":"<why this message owes no work>"}`,
  );
  console.log('');
  console.log('After commit, message is processed + addressed, and next queue item shows.');
  console.log('');
  console.log('{"help":"triage"} = AC-first process. {"help":"contract"} = rules.');
  return 0;
}

/** The carried triage state — acs + resolved ride in every echo so progress is always visible. */
function triageEcho(msgSid: string, state: StepState): Record<string, unknown> {
  const echo: Record<string, unknown> = { page: 'triage', message: msgSid };
  // A triage worker's lane rides along, so its next call still routes to its own pool.
  if (state.role !== undefined) echo.role = state.role;
  if (state.acs !== undefined) echo.acs = state.acs;
  const resolved = normalizeResolved(state.resolved);
  if (resolved.length > 0) echo.resolved = resolved;
  return echo;
}

function normalizeResolved(value: number[] | undefined): number[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter(n => Number.isInteger(n) && n > 0))].sort((a, b) => a - b);
}

/**
 * Which ACs of the board a task ALREADY covers, index (1-based) → the covering tasks.
 *
 * Resolution is STATE, not a per-call claim. It used to be read from the request's `resolved`
 * field alone, so every call re-derived the board from scratch: resolving AC 2 rendered AC 1 as
 * unresolved again — with AC 1's task listed directly above under "Linked tasks so far" — and the
 * next pass re-extracted it into a duplicate. Read it back from the tasks the message has
 * accumulated instead (each carries the AC texts it was extracted for / linked to), and an AC
 * stays resolved once a task covers it, no matter how many calls follow.
 */
function coveredAcs(acs: string[], linked: TaskRecord[]): Map<number, TaskRecord[]> {
  const covered = new Map<number, TaskRecord[]>();
  acs.forEach((ac, i) => {
    // `acsRestate` (exact-key OR word-variant), not a bare `acKey` match: a repeated AC linked
    // via a restatement (see the `triage: "link"` handler) never lands its own literal text on
    // the task, so an exact-string check here would report it as uncovered forever.
    //
    // `ac_aliases` alongside `acs` for the half the lexical test cannot reach: the link path
    // decides restatement SEMANTICALLY (it has the model loaded; this function does not, and is
    // deliberately pure — task 39by4oxrs1fa485h8lub), and records the wording it collapsed. So
    // the wording that collapsed is matched here as itself, with no model and no guessing.
    const hits = linked.filter(t =>
      [...(t.acs ?? []), ...(t.ac_aliases ?? [])].some(a => acsRestate(a, ac)),
    );
    if (hits.length > 0) covered.set(i + 1, hits);
  });
  return covered;
}

/** The full resolved set: what a task covers (persisted) plus what this call claims (bulk
 * pre-resolve via `resolved`, for ACs completed externally with no task of their own). */
function mergeResolved(state: StepState, covered: Map<number, TaskRecord[]>): number[] {
  return [...new Set([...normalizeResolved(state.resolved), ...covered.keys()])].sort(
    (a, b) => a - b,
  );
}

/**
 * A criterion is only "verified" when the worker can say what it did and what came back. These
 * are the mechanical floors that a bulk attestation cannot clear: an index, "yes", "done" or a
 * bare "verified" all fail them. They cannot make a lying worker honest — nothing inside a CLI
 * with no model in it can — but they make assuming strictly more expensive than checking.
 */
const VACUOUS_VERIFICATION = new Set([
  'all good',
  'as expected',
  'checked',
  'complete',
  'completed',
  'confirmed',
  'done',
  'fine',
  'fulfilled',
  'good',
  'it works',
  'looks good',
  'n/a',
  'na',
  'n a',
  'no',
  'no issues',
  'ok',
  'okay',
  'pass',
  'passed',
  'passes',
  'reviewed',
  'same as above',
  'satisfied',
  'see above',
  'self-reviewed',
  'self reviewed',
  'test',
  'tested',
  'true',
  'verified',
  'verified it',
  'works',
  'works as expected',
  'y',
  'yes',
]);

function vacuous(text: string): boolean {
  const normalized = text
    .trim()
    .toLowerCase()
    .replace(/[.!,;:]+$/g, '')
    .replace(/\s+/g, ' ');
  return VACUOUS_VERIFICATION.has(normalized);
}

/** A verdict entry that admits the criterion was not re-run or measured (msg flxnk7bcrb63stgncy27). */
const UNMEASURED =
  /\b(?:not\s+(?:re-?run|measured|verified|checked|run)|unmeasured|unverified|could\s+not\s+(?:run|measure|verify))\b/i;

/** A failure explained away as chance — the word a validator's verdict may use only with a logged
 *  reason (the complete page's flake gate). */
const FLAKE = /\bflak(e|es|ed|y|iness)\b/i;

/** The reason this per-AC entry does not count as a verification, or undefined if it does. */
function acCheckProblem(entry: AcCheck): string | undefined {
  const checked = (entry.checked ?? '').trim();
  const result = (entry.result ?? '').trim();
  if (checked === '') return 'no "checked" — say what you actually ran, read or looked at.';
  if (result === '') return 'no "result" — say what that check showed.';
  if (checked.length < 10 || vacuous(checked))
    return `"checked": "${checked}" names no actual check — command, file+lines, screen you looked at.`;
  if (result.length < 10 || vacuous(result))
    return `"result": "${result}" states no outcome — what did check actually show?`;
  if (vacuous(result.replace(/^(the |it |this )/, '')))
    return `"result": "${result}" states no outcome.`;
  return wiringProblem(entry);
}

/** The wiring fields of an entry, only the ones set — for persisting beside checked/result. */
function wiringOf(
  e: Pick<AcCheck, 'reachedFrom' | 'noEntryPoint'>,
): Pick<AcCheck, 'reachedFrom' | 'noEntryPoint'> {
  return {
    ...(e.reachedFrom?.trim() ? { reachedFrom: e.reachedFrom.trim() } : {}),
    ...(e.noEntryPoint?.trim() ? { noEntryPoint: e.noEntryPoint.trim() } : {}),
  };
}

/** The acceptance fields of an entry, only the ones set — for persisting beside checked/result. */
function acceptanceOf(
  e: Pick<AcCheck, 'accepted' | 'acceptedBy' | 'acceptedWhyNot'>,
): Pick<AcCheck, 'accepted' | 'acceptedBy' | 'acceptedWhyNot'> {
  return {
    ...(e.accepted?.trim() ? { accepted: e.accepted.trim() } : {}),
    ...(e.acceptedBy ? { acceptedBy: e.acceptedBy } : {}),
    ...(e.acceptedWhyNot?.trim() ? { acceptedWhyNot: e.acceptedWhyNot.trim() } : {}),
  };
}

/** Why a validator's entry is not an acceptance from the user's seat, or undefined if it is. */
function acceptanceProblem(entry: AcCheck, userConfirmed: boolean): string | undefined {
  const accepted = (entry.accepted ?? '').trim();
  const whyNot = (entry.acceptedWhyNot ?? '').trim();
  if (accepted.length < 20 || vacuous(accepted))
    return accepted
      ? `"accepted": "${accepted}" says nothing about what was exercised and seen.`
      : 'no "accepted".';
  if (!entry.acceptedBy) return 'no "acceptedBy".';
  if (entry.acceptedBy !== AcceptedBy.run && (whyNot.length < 15 || vacuous(whyNot)))
    return `"acceptedBy": "${entry.acceptedBy}" needs "acceptedWhyNot" — why no automated run against the product was possible.`;
  // 2026-11-10: a validator labelled a filtered test "run". A run drives the product, not a test file.
  if (
    entry.acceptedBy === AcceptedBy.run &&
    `${entry.checked ?? ''} ${accepted}`.match(PATH_TOKEN)?.some(p => TEST_PATH.test(p))
  )
    return '"acceptedBy": "run" names a test file — that is "spec". A run uses the delivered thing itself, the way the user will; else say "spec" with "acceptedWhyNot".';
  if (entry.acceptedBy === AcceptedBy.user && !userConfirmed)
    return '"acceptedBy": "user" needs the user\'s answer to a question naming this criterion in "confirmAcs".';
  return undefined;
}

/** Stamp the tree when a task is claimed, for its changed-files list. Never blocks a claim. */
function stampClaim(task: string): void {
  try {
    stampTree(stepProjectRoot(), task);
  } catch {}
}

/** Files no validation guide has to cover: tests and docs. */
const GUIDE_EXEMPT = /(^|\/)(__tests__|tests?|docs?)\/|\.(test|spec)\.[^/]+$|\.mdx?$/i;

/** Why a verdict's "guides" do not cover every file the task changed, or undefined. */
async function guideGapLines(
  db: Surreal,
  task: TaskRecord,
  named: string[] | undefined,
): Promise<string[]> {
  const gs = await listGuides(db, stepProjectRoot());
  const names = new Set((named ?? []).map(n => n.trim()).filter(Boolean));
  const covered: string[] = [];
  const uncovered: string[] = [];
  const need = new Set<string>();
  for (const f of task.files ?? []) {
    if (GUIDE_EXEMPT.test(f)) continue;
    const g = guideFor(gs, f);
    if (!g) uncovered.push(f);
    else {
      need.add(g.name);
      covered.push(
        `${f} → "${g.name}" (${g.paths.map(p => shownPath(gs, p) || '<whole project>').join(', ')})`,
      );
    }
  }
  const unknown = [...names].filter(n => !gs.some(g => g.name === n));
  const missing = [...need].filter(n => !names.has(n));
  if (!uncovered.length && !unknown.length && !missing.length) return [];
  return [
    ...(covered.length ? ['Changed, covered:', ...covered.map(c => `  ${c}`)] : []),
    ...(uncovered.length ? ['Changed, NO guide covers:', ...uncovered.map(f => `  ${f}`)] : []),
    ...(missing.length ? [`Not named in "guides": ${missing.map(m => `"${m}"`).join(', ')}`] : []),
    ...(unknown.length ? [`No such guide: ${unknown.map(m => `"${m}"`).join(', ')}`] : []),
  ];
}

/** A path-like token: something with a slash or a file extension. */
const PATH_TOKEN = /[\w.@-]*(?:\/[\w.@-]+)+|[\w@-]+\.[a-z]{1,5}\b/gi;
/** A path that is a test, not product: test/spec files and test folders. */
const TEST_PATH = /(?:\.(?:test|spec)\.|(?:^|\/)(?:__tests__|tests?|e2e)\/)/i;

/**
 * Wired, not modelled: the reason this entry does not say where the RUNNING product reaches the
 * code, or undefined if it does. Nine tasks closed on an in-memory model only their own unit tests
 * called; a proof now has to name the product entry point, or say why the criterion has none.
 */
function wiringProblem(entry: AcCheck): string | undefined {
  const reached = (entry.reachedFrom ?? '').trim();
  const none = (entry.noEntryPoint ?? '').trim();
  const ask =
    '"reachedFrom":"<where the user meets the delivered thing, openable: path, URL, `command` or page → how it gets to the new work>" ' +
    '(code: entry point the product runs → call path; doc: where readers find it; finding/decision: where it is recorded and applied), ' +
    'or "noEntryPoint":"<why nothing reaches it: a removal, the tests themselves>".';
  if (reached === '' && none === '')
    return `no "reachedFrom" — work nothing reaches (code only its tests call, a doc nobody links) is not done. Add ${ask}`;
  if (reached !== '') {
    if (reached.length < 15 || vacuous(reached))
      return `"reachedFrom": "${reached}" names no entry point. Add ${ask}`;
    const paths = reached.match(PATH_TOKEN) ?? [];
    // 2026-11-10: function names alone ("a -> b -> c") cannot be opened and followed.
    if (paths.length === 0 && !/`[^`]+`/.test(reached))
      return `"reachedFrom": "${reached}" names nothing that can be opened — give the path, URL or \`command\` it starts at, so it can be followed. ${ask}`;
    if (paths.length > 0 && paths.every(p => TEST_PATH.test(p)))
      return `"reachedFrom": "${reached}" names only tests — a test reaching the work is not the user reaching it. Wire it in, then name where the user meets it. ${ask}`;
    return undefined;
  }
  if (none.length < 15 || vacuous(none))
    return `"noEntryPoint": "${none}" gives no reason. Add ${ask}`;
  return undefined;
}

/** Per-criterion status: verified here (with its check), inherited from a subtask, or open. */
function renderAcVerificationBoard(
  criteria: string[],
  verified: Map<number, AcCheck>,
  coveredBy: Map<number, string>,
): string {
  const answered = criteria.filter((_, i) => verified.has(i + 1) || coveredBy.has(i + 1)).length;
  const lines = [`Criteria (${answered}/${criteria.length} verified):`];
  criteria.forEach((c, i) => {
    const n = i + 1;
    const v = verified.get(n);
    if (v) {
      lines.push(`  ${n}. ✓ ${c}`);
      lines.push(`       checked: ${v.checked}`);
      lines.push(`       result:  ${v.result}`);
    } else if (coveredBy.has(n)) {
      lines.push(`  ${n}. ↳ covered by subtask ${coveredBy.get(n)} — ${c}`);
    } else {
      lines.push(`  ${n}. ⬜ ${c}`);
    }
  });
  return lines.join('\n');
}

/** The stamp `complete` writes on a validator's verdict, as opposed to the builder's `Verified: `. */
const VALIDATED_STAMP = 'Validated (independent re-check): ';

/** A subtask a validator may take a criterion from: done, and passed by its own validator. */
function validatedChild(c: TaskRecord): boolean {
  return (
    (c.state === 'done' || c.state === 'archived') && (c.dx_notes ?? '').includes(VALIDATED_STAMP)
  );
}

/** A criterion that only says every subtask is done ("done-when: every bug child is done."). */
const ALL_SUBTASKS_DONE =
  /^(?:done-when:\s*)?(?:every|all)\b[\w\s-]{0,30}?\b(?:child|children|sub-?tasks?)\s+(?:(?:is|are|show|shows|shown|marked|as)\s+)*done\.?$/i;

/**
 * Criteria the tracker proves from subtask states, with what it read (msg vtf5tgfj: a validator
 * asked the user to confirm "every bug child is done" on an audit task — a state the
 * tracker holds). Empty unless the task has subtasks and each is done.
 */
function subtasksDoneAcs(criteria: string[], children: TaskRecord[]): Map<number, string> {
  const seen = new Map<number, string>();
  if (children.length === 0 || children.some(c => c.state !== 'done' && c.state !== 'archived'))
    return seen;
  const read = `tracker read subtask states: all ${children.length} done (${children.map(c => shortId(c.id)).join(', ')})`;
  criteria.forEach((c, i) => {
    if (ALL_SUBTASKS_DONE.test(c.trim())) seen.set(i + 1, read);
  });
  return seen;
}

/** The headline of a subtask's last completion stamp — its validator's when it has one. */
function childVerdict(c: TaskRecord): string {
  const notes = c.dx_notes ?? '';
  const at = Math.max(notes.lastIndexOf(VALIDATED_STAMP), notes.lastIndexOf('Verified: '));
  return at === -1
    ? `subtask ${shortId(c.id)} done, no completion stamp`
    : notes.slice(at).split('\n')[0];
}

/** The other half of the branch page: what the finished subtasks were themselves verified against,
 * so the agent can say which parent criteria they carry (the CLI cannot judge that — no model). */
function renderSubtaskAcs(children: TaskRecord[], states: Map<string, EffectiveTaskState>): string {
  const lines = ["Subtask ACs (each already verified by that subtask's own completion):"];
  for (const c of children) {
    lines.push(`  ${shortId(c.id)} [${shownState(c, states)}] "${orderText(c)}"`);
    const cacs = c.acs ?? [];
    if (cacs.length === 0) lines.push(`      (no ACs — done-when: ${c.verify ?? '(none)'})`);
    for (const a of cacs) lines.push(`      • ${a}`);
  }
  return lines.join('\n');
}

function renderAcBoard(acs: string[], resolved: number[]): string {
  const lines = [`ACs (${resolved.length}/${acs.length} resolved):`];
  acs.forEach((ac, i) => {
    lines.push(`  ${i + 1}. ${resolved.includes(i + 1) ? '✓' : '⬜'} ${ac}`);
  });
  return lines.join('\n');
}

/** One word, nothing else — the shape that states no demand by itself. */
function isBareTopicWord(text: string): boolean {
  const trimmed = text.trim();
  return trimmed !== '' && !/\s/.test(trimmed) && /[\p{L}\p{N}]/u.test(trimmed);
}

/**
 * PRECEDENT for a message that has arrived before, printed on the triage page itself.
 *
 * The invariant it serves: the same body must not collect two different verdicts. Measured
 * 2026-09-17 on the live tracker (task izfinx67pwxq2yvff0xm), twelve messages reading exactly
 * "models" had been triaged — five linked to the same two carrier tasks with an AC, seven closed
 * with no AC and no task — because each worker met the word cold and re-derived a verdict from
 * scratch. So the earlier arrivals and what they were dispositioned as are shown, unasked.
 *
 * It STATES the precedent, it does not impose it: a body that repeats can still carry new intent,
 * because a short one means whatever the message above it asked (user ruling on question qrv9ai6 —
 * "if you see a one word message that makes no sense on its own, you know to look up message
 * chain, and you may associate it with a recently created task"). Reading the chain is what
 * decides; what the page removes is the worker's excuse for never looking.
 */
async function renderRepeatPrecedent(db: Surreal, m: MessageRecord, msgSid: string): Promise<void> {
  const earlier = await findIdenticalMessages(db, m);
  const bare = isBareTopicWord(m.text);
  if (earlier.length === 0) {
    if (!bare) return;
    // A first-of-its-kind bare word: no precedent to inherit, but the same reading is owed.
    console.log(
      `This message is ONE WORD, so it states no demand by itself — do not guess one. Read what it follows: {"page":"chain","message":"${msgSid}","depth":6}, and judge it against task that conversation was about. It may well be real ask in shorthand.`,
    );
    console.log('');
    return;
  }
  // The MOST RECENT few only: on the live tracker one body ("." x34) has dozens of arrivals, and
  // a page that lists them all buries the exit it is offering. The count still states the whole.
  const shown = earlier.slice(-3);
  console.log(
    `PRECEDENT — this exact body has arrived ${earlier.length} time(s) before this one${
      shown.length < earlier.length ? `; the ${shown.length} most recent` : ''
    }:`,
  );
  for (const prior of shown) {
    const priorSid = shortId(prior.id);
    const carriers = await getTasksLinkingMessage(db, prior.id);
    const verdict =
      prior.processed_at === undefined
        ? 'still in queue'
        : carriers.length > 0
          ? `carried by ${carriers.map(t => shortId(t.id)).join(', ')}`
          : 'closed as zero work, carrying no task';
    console.log(`  msg:${priorSid}  ${verdict}`);
  }
  console.log('');
  console.log(
    'Same body must not collect two different verdicts. If this arrival says nothing earlier one did not, record that in one call instead of re-triaging it:',
  );
  console.log(
    `  {"page":"triage","message":"${msgSid}","covered_by":"msg:${shortId(earlier[earlier.length - 1].id)}"}`,
  );
  console.log(
    `  — that links this message to whatever covers it and takes it out of queue.${
      bare
        ? ' This body is ONE WORD, so it carries no intent of its own: what decides is conversation it sits in — read it with {"page":"chain","message":"' +
          msgSid +
          '","depth":6} before either exit.'
        : ''
    }`,
  );
  console.log(
    'If chain shows it IS asking for something new, triage it normally below and say what changed.',
  );
  console.log('');
}

/**
 * A parked finding is an AGENT's words, not the user's ask: say so, and put the user's capture
 * policy in front of the triage run, which is the lane that applies it — a finding the policy says
 * to ignore gets a no-work verdict instead of a task.
 */
async function renderFindingProvenance(db: Surreal, m: MessageRecord): Promise<void> {
  const from = m.task_context ? ` while working on task ${shortId(m.task_context)}` : '';
  console.log('');
  console.log(
    `This is FINDING agent parked${from} (kind: ${m.finding_kind ?? 'other'}), not user's words.`,
  );
  if (m.finding_note) {
    console.log("User added context to it — weigh it as user's words:");
    console.log(`  ${m.finding_note.split('\n').join('\n  ')}`);
  }
  const { policy } = await readFindingSettings(db);
  if (policy === '') return;
  for (const line of findingPolicyLines(policy)) console.log(line);
  console.log(
    'Apply it: finding policy says to ignore gets "no_work": true with policy as "reason".',
  );
}

async function renderTriagePage(
  db: Surreal,
  m: MessageRecord,
  state: StepState,
  note?: string,
): Promise<void> {
  // This page IS the triage lane's "start": handing the message to an agent is the moment it
  // becomes in-progress work, exactly as the start page marks a task in_progress. Without it the
  // triage lane runs with `active: 0` and nothing else set, which reads identically to an idle
  // tracker (db/messages.ts `markMessageTriageStarted`). Re-stamped on every render — a heartbeat.
  // Skipped for a PROBE (`state.probe`): the stop gates render this page on every stop just to
  // quote it back, and a checkout taken there belongs to nobody — see `StepState.probe`.
  if (state.probe !== true) await markMessageTriageStarted(db, m.id);
  const linked = await getTasksLinkingMessage(db, m.id);
  // `taskRow` demands the effective state on purpose; `linked.map(taskRow)` handed it the ARRAY
  // INDEX, so these rows rendered `[0]`, `[1]`, … — a state string backed by nothing at all
  // (87nubhch0hjs505pvbiz's own defect class, and four of the type-check baseline's errors).
  const linkedStates = await effectiveStatesFor(db, linked);
  const remaining = (await listUnprocessedMessages(db)).length;
  const msgSid = shortId(m.id);
  // The board's ticks come from the linked tasks, not from this call's `resolved` — see coveredAcs.
  const resolved = mergeResolved(state, coveredAcs(state.acs ?? [], linked));
  console.log(stepLine(triageEcho(msgSid, { ...state, resolved })));
  console.log('');
  if (note) console.log(`${note}\n`);
  if (m.requeue_reason) console.log(`↻ ${m.requeue_reason}\n`);
  for (const line of await triageGuidanceLines(db)) console.log(line);
  console.log(fencedMessage(m));
  // Files that came WITH the ask — a pasted screenshot above all. Printed HERE and not only on
  // `show`/`start` because triage is the FIRST reader: it writes the task and its ACs from this
  // message, so a lane that cannot tell an image arrived extracts the words alone and the picture
  // is lost before any later page could offer it (user ruling q9ia45k: "they must be listed when
  // LLM asks about them"). Listed, never dumped — same describe-once listing every reader gets.
  const msgAttachments = attachmentListing(await attachmentsForMessage(db, m), { triage: true });
  if (msgAttachments !== '') console.log(msgAttachments);
  if (m.author === 'agent') await renderFindingProvenance(db, m);
  if (m.guidance) {
    console.log('');
    for (const line of await guidanceLines(
      db,
      msgSid,
      m.guidance_scope,
      m.guidance_agent_places === true,
    ))
      console.log(line);
  }
  console.log('');
  console.log(
    linked.length === 0
      ? 'Linked tasks so far: (none)'
      : `Linked tasks so far:\n${linked.map(t => taskRowFrom(t, linkedStates)).join('\n')}`,
  );
  console.log('');
  await renderRepeatPrecedent(db, m, msgSid);
  if (state.acs === undefined) {
    console.log('Step: triage — ACs first. Extract every independently verifiable outcome.');
    console.log(
      'Add "acs": ["<AC 1>", "<AC 2>", ...] — list all ACs at once. Then resolve each one-at-a-time.',
    );
    console.log(
      '"acs" call = ACs only, no "task" object: the reply then asks how to resolve each AC.',
    );
    console.log(
      'If zero work from this message, send: {"page":"triage","message":"<id>","acs":[],"no_work":true,"reason":"<why>"}',
    );
    console.log('');
    console.log('Request expects WORK DONE, not research. Each AC names outcome USER will see');
    console.log(
      '("Harness shows topic rules and lets me add one"), never step toward it ("compare X',
    );
    console.log('with Y", "decide whether…", "fix or file"). Research ask needs is filed AS TASK');
    console.log("(extract it), never written as message's criteria. Message with criteria but no");
    console.log(
      'linked task is not triaged — tracker sends it back here. Only no_work keeps it out.',
    );
    console.log('');
    console.log('AC is demand — something task will be VERIFIED against ("app matches proto",');
    console.log(
      '"messages land in table"). Dev-server note, finding, or other background info is NOT',
    );
    console.log(
      'AC — never put it in acs[]. It belongs on task as context instead: {"page":"enrich"}',
    );
    console.log(
      'after extract/link, or {"page":"discovery"} for investigation finding. Example of the',
    );
    console.log(
      'mistake: "Note dev-server access: app runs at https://localhost:3000/..." is context, not demand.',
    );
    console.log('');
    console.log(
      'Earlier msg dup = deliberate re-ask: count in full. Chain context: {"page":"chain","depth":N}',
    );
    console.log('');
    // A guidance message already carries its own extraction prompt, printed under the message.
    if (!m.guidance) for (const line of await triageRuleLines(db, msgSid)) console.log(line);
    console.log('{"help":"triage"} explains AC-first. {"help":"contract"} = task rules.');
  } else {
    console.log(renderAcBoard(state.acs, resolved));
    console.log('');
    const unresolvedIdx = state.acs.map((_, i) => i + 1).filter(n => !resolved.includes(n));
    if (unresolvedIdx.length > 0) {
      console.log(
        `Step: triage — resolve each AC one-at-a-time via ac:N. Next: ${unresolvedIdx[0]}.`,
      );
      console.log('');
      console.log('  Go do real work (edit files, write code), then come back and resolve AC:');
      console.log('');
      console.log('  To create new tracked task for this AC:');
      console.log(
        '    {"page":"triage","message":"<id>","ac":<N>,"triage":"extract","ask":"...","verify":"<file+command>","summary":"...","confirm":true}',
      );
      console.log('');
      console.log('  To link AC to existing task that already covers it:');
      console.log(
        '    {"page":"triage","message":"<id>","ac":<N>,"triage":"link","tasks":["<task-id>"]}',
      );
      console.log('');
      console.log('  Unclear? Create task ANYWAY, then attach question(s) to it — task is what');
      console.log('  question hangs on, so extract first and ask second:');
      console.log(
        '    {"page":"question","task":"<the id extract just printed>","ask":"<one sentence>","verify":"<done-when>","summary":"<~10 words>"}',
      );
      console.log('');
      const unresolvedSample = unresolvedIdx.slice(0, 10).join(',');
      console.log(
        '  Already done everything, with no task needed for any of it? Pre-resolve in one shot —',
      );
      console.log(
        `  "confirm":true is what says so: AC(s) ${unresolvedSample} end up on NO task, tracked nowhere.`,
      );
      console.log(
        `    {"page":"triage","message":"<id>","triage":"done","resolved":[${unresolvedSample}],"confirm":true}`,
      );
      console.log('');
      console.log('  Any measurement you write into task carries its status: OBSERVED (say HOW) ·');
      console.log(
        '  HYPOTHESIS (executor re-derives it) · counts DATED and LOWER BOUND (re-run them).',
      );
      console.log('');
      console.log(
        '{"help":"triage"} explains AC-first. {"help":"extract"} = fields. {"help":"link"} = linking.',
      );
      console.log(
        '{"help":"evidence"} = what claim may say. {"help":"traps"} = named traps. {"help":"contract"} = rules.',
      );
    } else {
      console.log(
        'Step: triage — all ACs resolved. Send {"page":"triage","message":"<id>","triage":"done"} to finish.',
      );
      console.log('');
      console.log('{"help":"triage"} explains process. {"help":"contract"} = task rules.');
    }
  }
  console.log('');
  console.log(`${remaining} other message(s) still in queue.`);
}

/**
 * The STANDING-RULE exit, printed with the tags the index already carries so the worker reuses one
 * before coining one. A message like "all testing must be black-box only" is a rule for every later
 * task, and without this prompt it only ever became a task criterion or a zero-work close.
 */
async function triageRuleLines(db: Surreal, msgSid: string): Promise<string[]> {
  return [
    'States STANDING RULE (convention for all later work, e.g. "all testing must be black-box only")?',
    'File it into topic index on any triage call — rule-only message pairs it with zero-work close:',
    `  {"page":"triage","message":"${msgSid}","acs":[],"no_work":true,"reason":"standing rule, filed to topic index","rule":{"tags":["<tag>"],"text":"<Short declarative title>\\n<the full rule>","rule":"<one line: what to do>"}}`,
    '  "rule" inside is the ONE line every task brief prints under title — required.',
    '  Several rules in one message: send "rule" as array, one {"tags","text","rule"} each.',
    'Rule needs TRACKER or CODE to change before it can hold (new mark, new order, new check)?',
    'Then it is ALSO work: file task for that change as usual, send "rule" on same call. Zero-work',
    'close only when agents can follow rule with what exists today.',
    ...(await ruleWritingLines(db)),
    '',
  ];
}

/**
 * GUIDANCE the user wrote on the Harness Guidance tab: standing guidance by construction, with no
 * tag or title — the worker splits it into topic-index entries itself (user notes dx9419f4,
 * dx1d4e5b, dx5277e1). Printed right under the message, so it is the first instruction read.
 */
/**
 * The triage lane's standing context: what the index holds for EVERY worker (`all-work`) and for
 * triage workers (`lane/triage`). A message carries no tags, so these are the only entries that
 * reach it. Empty when nothing is filed under either.
 */
async function triageGuidanceLines(db: Surreal): Promise<string[]> {
  const carried = await listTopicEntriesForTags(db, briefTopicTags([], 'triage'), {
    lane: 'triage',
  });
  if (carried.length === 0) return [];
  return [
    'STANDING CONTEXT — shared base of rules and hints user already gave, kept so workers do not stall or ask user same thing again.',
    `  You get only rules triage needs: "all-work" (every worker) and "${laneTag('triage')}" (every triage worker). Rules for other roles are left out.`,
    '  Each rule: [id] (its tags, i.e. subject words), then what to do. Follow each while you triage.',
    ...carried.flatMap(({ tag, entries }) => [
      `  ${tag} — ${entries.length} entr${entries.length === 1 ? 'y' : 'ies'}`,
      ...entries.flatMap(topicEntryLines),
    ]),
    '',
  ];
}

async function guidanceLines(
  db: Surreal,
  msgSid: string,
  scope: readonly string[] = [],
  agentPlaces = false,
): Promise<string[]> {
  return [
    'GUIDANCE FOR AGENTS — user wrote this on Harness Guidance tab. It is standing guidance,',
    'not request for work. Split it into topic-index entries YOURSELF (user gave no tag or',
    'title), file them, and close message in same call.',
    ...(scope.length > 0
      ? [
          `  SCOPE — user scoped it to ${scope.map(t => `"${t}"`).join(', ')}. Tracker adds these tags to every`,
          '    entry you file from it; send subject tags only, or none when the scope alone says where it applies.',
        ]
      : []),
    '  ENTRIES — one per independent rule. Two unrelated instructions are two entries; one rule with',
    '    its reasons and examples is one entry.',
    '  KEEP ALL DETAIL — never summarise. Every path, command, `code` span, list item, skip and',
    '    never-rule survives in some entry, verbatim where quoted. Filing that drops one is refused.',
    ...(await ruleWritingLines(db)),
    ...(agentPlaces ? placementLines() : []),
    'Send every entry in ONE call:',
    `  {"page":"triage","message":"${msgSid}","acs":[],"no_work":true,"reason":"guidance filed to topic index","rule":[{"tags":["<tag>"],"text":"<Title>\\n<the rule>"}]}`,
    'Part of it asks for work instead of stating rule? Triage that part as usual, and send "rule"',
    'on same call. Reads like work only ("use skill X")? Still rule: file it. Message closes only',
    'once entry is filed from it.',
  ];
}

/**
 * GUIDANCE KEEPS EVERY INSTRUCTION (task biyvz9l3yz3pymycso1u). A weak model filed a seven-source
 * guidance message as one line naming none of them. Model-independent gate: every `code` span of
 * the message appears verbatim in the filed text, and every line with 3+ content words keeps at
 * least half of them. Returns the dropped spans and lines; empty when nothing is lost.
 */
function guidanceDropped(message: string, filed: string): string[] {
  const words = (s: string) =>
    (s.toLowerCase().match(/[a-z0-9]+/g) ?? [])
      .filter(w => w.length >= 4)
      .map(w => w.replace(/s$/, ''));
  const kept = new Set(words(filed));
  const flat = filed.replace(/\s+/g, ' ');
  const spans = [
    ...new Set([...message.matchAll(/`([^`\n]+)`/g)].map(m => m[1].replace(/\s+/g, ' '))),
  ];
  const lines = message
    .split('\n')
    .map(l => l.trim())
    .filter(l => !l.startsWith('#'))
    .filter(l => {
      const own = [...new Set(words(l))];
      return own.length >= 3 && own.filter(w => kept.has(w)).length * 2 < own.length;
    });
  return [...spans.filter(s => !flat.includes(s)).map(s => `\`${s}\``), ...lines];
}

/**
 * GUIDANCE CLOSES ONLY WITH AN ENTRY. Guidance is standing guidance by construction; a worker that
 * reads it as a work request ("use skill X for reviews" → task "build skill X") closed it with a
 * task and no entry, and the lane it was scoped to never got the rule (task 8jk03w4gd5ukhzf606km).
 * Undefined when an entry was filed from the message, this call or earlier; else the refusal code.
 */
async function refuseUnfiledGuidance(
  db: Surreal,
  message: MessageRecord,
  echo: Record<string, unknown>,
): Promise<number | undefined> {
  if (!message.guidance || (await listTopicEntriesFromSource(db, message.id)).length > 0)
    return undefined;
  const msgSid = shortId(message.id);
  return promptError(
    echo,
    `msg:${msgSid} is GUIDANCE and no topic entry is filed from it — message stays open.`,
    `Guidance is rule first, even when it also asks for work. File its entries: add "rule":[{"tags":["<tag>"],"text":"<Title>\\n<the rule>","rule":"<one line>"}] to this call. Work it asks for still gets task, as usual.`,
    '{"help":"topic"} = how to pick tag and write text.',
  );
}

/**
 * A MESSAGE THAT OWES A TASK cannot close as zero work (task hzyvknei8sxb010xpy0s). Two shapes:
 * an explicit "file / create / log a task" ask, and a rule that only points at another task's
 * rules — msg:f0lmx5mag7j8gmyoawz8 and msg:fv3ar477w3q892szba5c ("all the rules of task:<id> must
 * become mandatory") were closed as standing rules with no task, though the prompt already said a
 * rule needing change is also work, and the user had to re-ask until one was filed.
 */
function refuseOwedTask(message: MessageRecord, echo: Record<string, unknown>): number | undefined {
  const text = message.text;
  const asksForTask =
    /\b(file|create|log|open|add|make)\s+(a|an|the|new|one)?\s*(new\s+)?(bug\s+)?task\b/i.test(
      text,
    );
  const pointsAtTaskRules = /\brules?\s+(of|from|in)\s+task:\w+/i.test(text);
  if (!asksForTask && !pointsAtTaskRules) return undefined;
  const msgSid = shortId(message.id);
  return promptError(
    echo,
    asksForTask
      ? `msg:${msgSid} asks for a task — it cannot close as zero work; message stays open.`
      : `msg:${msgSid} asks for a task — its rule only points at another task's rules, so agents cannot follow it until that work is done; message stays open.`,
    `File the task it asks for: {"page":"triage","message":"${msgSid}","ac":1,"triage":"extract",...}, or link the existing one ("triage":"link"). A rule it states still goes in "rule" on that call.`,
    '{"help":"triage"} = AC-first process.',
  );
}

/**
 * WHERE AN ENTRY APPLIES, whole — for guidance whose user left placement to the agent
 * (`guidance_agent_places`). Self-contained: an agent with only this section places a rule right.
 * Built from the tag lists, so a new lane or moment cannot go unexplained.
 */
function placementLines(): string[] {
  const [question, allWork] = TRIGGER_TAGS;
  const [start, progress, end] = MOMENT_TAGS;
  const lanes: Record<GuidanceLane, string> = {
    task: 'worker that does task: codes, tests, commits',
    triage: "worker that turns user's messages into tasks and acceptance criteria",
    validate: 'worker that checks finished task against its criteria, may reject it',
  };
  return [
    'PLACEMENT — user left it to YOU where each rule applies. Tags decide who reads rule and when.',
    '  Wrong place = rule never read by agent who needs it, or noise in every brief. Pick per rule.',
    '  HOW RULES REACH AGENTS — every task worker and validator gets brief when it picks up task:',
    '    rules under task\'s own tags, under "all-work", under its lane tag. Triage worker gets',
    '    "all-work" and "lane/triage" only — no task yet. Brief prints title + "rule" line only.',
    '  KINDS OF TAG:',
    '    subject tag (e.g. "test", "ui", "db") — briefed to task worker and validator of every task',
    '      carrying that tag (triage tags tasks by subject). Workers can also read tag mid-task.',
    '      Use for rule that matters only when work touches that subject.',
    `    "${allWork}" — every worker, every lane, every task. Use for rule about how to do ALL work.`,
    '      Stands alone: never beside other tags.',
    `    "${question}" — read when task worker is about to ask user something. Rule that answers it`,
    '      lets worker go on without asking. Use for standing answer to decision ("pick SQLite").',
    '      Beside subject tag: only questions on tasks with that tag.',
    ...GUIDANCE_LANES.map(lane => `    "${laneTag(lane)}" — only ${lanes[lane]}.`),
    '      Lane tag NARROWS: alone = every worker of that lane; beside subject tag = only that lane on',
    '      tasks with subject; beside "question" = only that lane\'s questions.',
    `    "${start}" — step task worker must do and confirm before work begins ("commit leftovers").`,
    `    "${progress}" — check task worker confirms each time it logs progress.`,
    `    "${end}" — step task worker must do and confirm before task may finish ("commit all work").`,
    '      Moment tag is read at that moment ONLY, never in brief. Alone = every task; beside subject',
    '      tag = only tasks with it. Task workers only — no lane tag beside it.',
    '  FOLDER — every rule covers only folder holding this .guide. No tag widens that.',
    '  PICK, first match wins:',
    '    1. Step at fixed point of task run (before start, at each log, before finish)? → moment tag.',
    `    2. Settles decision worker would ask user? → "${question}" (+ subject tag if only there).`,
    '    3. Only one kind of worker needs it? → its lane tag (+ subject tag if only there).',
    '    4. Only work on one subject needs it? → subject tag, reuse one from index above.',
    `    5. Every worker on every task needs it? → "${allWork}".`,
    '    Narrowest tags that still reach every agent who must follow rule. Scope tags (moment, lane,',
    '    "question", "all-work") go in "tags" like subject tags.',
    '  EXAMPLES: "commit before finishing" → ["moment/end"]. "validators rerun every check" →',
    '    ["lane/validate"]. "UI uses design tokens" → ["ui"]. "on any DB choice pick SQLite" →',
    '    ["question"]. "write plain words everywhere" → ["all-work"].',
  ];
}

/**
 * HOW TO WRITE AN ENTRY — tag, title, rule — with the index's own tags beside it, so a tag is
 * judged against what exists. Its no-meta rule has the one exception
 * decided on task `keqagyxkc6fw9w5iappx`: the trigger tags, which code names.
 */
async function ruleWritingLines(db: Surreal): Promise<string[]> {
  const byTag = groupTopicEntriesByTag(await listAllTopicEntries(db));
  const tags = [...byTag.keys()].sort();
  return [
    '  TAGS — reuse first. ONE subject tag per rule: the one agent about to do this work looks',
    '    under. Test it: would that agent look there, and does it keep unrelated rules out?',
    '    Second tag only when rule governs two subjects worked on separately ("Touch targets',
    '    are 44px or larger" is "ui" and "a11y"). Never synonyms side by side: "ui"+"ux",',
    '    "vcs"+"version-control", "test"+"tdd"+"testing" are ONE subject — use tag below, or one word.',
    '    New tag is lowercase-hyphenated, one subject, broad enough to gather more rules: "test",',
    '    not "blackbox-test-for-login", not "code". Flat: no "/" — rule about one area\'s UI',
    '    carries both tags ("mobile-app", "ui"). Never vague ("misc", "important",',
    '    "general", "decision", "workflow"), never kind of task ("bug", "feature": rule for',
    '    every one goes under "all-work"), never about index ("rule", "topic", "guidance"),',
    '    never twin of tag below.',
    '  SOURCE IS NOT SUBJECT — tag and title name what rule governs, never where it came from.',
    '    Rules pulled from audit, review or tool report ("UI-kit audit", "lint report") are',
    '    about parts they name: tag each by that part ("button", "modal", "nav") plus area',
    '    ("ui"), so worker touching that part finds it. Tool tag only for rule',
    '    about using that tool itself.',
    '  SCOPE — rule covers only folder holding this .guide. Write it for that folder: "commit"',
    '    = commit files under it.',
    '  TITLE — first line, 100 characters at most: rule itself as declarative statement',
    '    ("Tests are black-box only"), never heading ("Testing", "About tests").',
    "  BODY — lines under title: what to do and when it applies, with user's reason",
    "    when they gave one. Imperative and checkable, in user's terms; add nothing they did",
    '    not say. One rule once: same instruction split over two entries is one entry.',
    '  "rule" — ONE line, required: what to do, imperative. Task briefs print title + this line',
    '    only, never body — so never background ("We strive for…"), always instruction.',
    tags.length === 0
      ? '  Index has no tags yet — every tag you send is new.'
      : '  Tags in index — entries · first title:',
    ...tags.map(tag => {
      const entries = byTag.get(tag) ?? [];
      return `    "${tag}" (${entries.length}) — ${entries[0] ? topicTitleWithTags(entries[0]) : ''}`;
    }),
    `  Trigger tags name a moment, not subject: ${TRIGGER_TAGS.map(t => `"${t}"`).join(', ')}.`,
    '    "question" — read on every question worker raises, whatever its task\'s tags. File under',
    '    it rule that should settle questions.',
    '    "all-work" — briefed to every worker before it starts any task, whatever its tags. Rule',
    '    for how to do ALL work ("write tests first for every feature or bug fix") goes here,',
    '    not subject tag such as "test": worker on task not tagged "test" never reads that.',
    `  Moment tags limit rule to one point of task run: ${MOMENT_TAGS.map(t => `"${t}"`).join(', ')}.`,
    '    Alone, read by every task at that moment — never add "all-work" or subject synonyms to',
    '    reach more tasks ("commit your work before finishing" is "moment/end" alone).',
    '    "Before starting" rule is "moment/start", "before completing" is "moment/end" — ONE tag',
    '    with "/", never "moment" + "start".',
    `  Lane tags limit rule to one kind of worker: ${LANE_TAGS.map(t => `"${t}"`).join(', ')}.`,
    '    Alone, briefed to every worker of that lane ("lane/triage": "every AC names its proof");',
    "    beside subject tag, only to that lane's workers on tasks carrying subject.",
  ];
}

/** Does this triage call carry a WRITE, or is it just asking about a message? A payload that has
 *  nowhere to go must be refused (its content would be silently dropped); a bare enquiry can be
 *  answered. */
function carriesTriagePayload(state: StepState): boolean {
  return (
    state.acs !== undefined ||
    state.ac !== undefined ||
    state.triage !== undefined ||
    state.resolved !== undefined ||
    state.tasks !== undefined ||
    state.ask !== undefined
  );
}

/**
 * The answer for a `message` pin that is NOT the current queue head.
 *
 * One wording used to serve three completely different situations — "is wrong — current head is
 * msg:X" — and the cost was measured six times on task xd0zgmz4bs20yd4nnght: a worker whose
 * verdict had LANDED read it as failure, a worker whose turn had simply not come read it as
 * failure too, and both were steered by the Fix line onto the NEXT head, which is another
 * worker's item. So the three are told apart by name here, and none of them offers the new head
 * as a resend target.
 *
 * NOTHING IS WRITTEN on any of the three paths — no stamp on the named message, no checkout of
 * the head. That is asserted on the rows, not on the wording, in `triage-non-head.test.ts`,
 * because a wording-only spec is exactly what stayed green while note dx2387d2 was being filed.
 */
async function answerOffHeadMessage(
  db: Surreal,
  state: StepState,
  headSid: string,
): Promise<number> {
  const named = state.message ?? '';
  const row = await findMessageByShortId(db, named);
  const echo = { page: 'triage', message: named, ...(state.role ? { role: state.role } : {}) };

  // (1) NO SUCH MESSAGE — a typo or a stale id, not a turn-taking problem.
  if (!row) {
    return promptError(
      echo,
      `no message msg:${named} exists — nothing was triaged and nothing was written.`,
      `Check id against what recorded it. Any message that does exist prints with {"page":"chain","message":"${named}"}. Do NOT retarget this payload at another id to make it go through.`,
      '{"help":"triage"} = AC-first process.',
    );
  }

  // (2) ALREADY PROCESSED — the work LANDED, here or in a sibling lane. Never "wrong".
  if (row.processed_at) {
    const disposition = row.addressed_at ? 'processed and addressed' : 'processed';
    const linked = await getTasksLinkingMessage(db, row.id);
    const where =
      linked.length === 0
        ? 'It carries no task — it was dispositioned as zero-work.'
        : `It is carried by: ${linked.map(t => shortId(t.id)).join(', ')}.`;
    // A finisher (or a bare enquiry) is ANSWERED, on exit 0: "done" on a message that is already
    // done is the same statement the store already holds, and reporting it as a failure is what
    // made a correct worker believe its whole run had been rejected (note dxa1a70f).
    if (!carriesTriagePayload(state) || (state.triage === 'done' && state.ac === undefined)) {
      console.log(stepLine(echo));
      console.log('');
      console.log(`✓ msg:${named} is already ${disposition} — your work landed. ${where}`);
      console.log('');
      console.log('Nothing further is owed on this message. Report and end your turn.');
      console.log(
        `If it genuinely needs judging again, put it back in queue first: {"page":"retriage","messages":["${named}"],"confirm":true}.`,
      );
      return 0;
    }
    return promptError(
      echo,
      `msg:${named} is already ${disposition} — it left queue before this call, so nothing here was written. ${where}`,
      `Read what landed with {"page":"chain","message":"${named}"} and add anything missing to task above via {"page":"enrich"}. If message really does need fresh verdict: {"page":"retriage","messages":["${named}"],"confirm":true}, then step '{}'.`,
      '{"help":"triage"} = AC-first process.',
    );
  }

  // (3) STILL QUEUED, BUT NOT ITS TURN. Triage runs one message at a time, in order (settled
  // question qcadksr), so this message is not opened — but the call is not a failure either, and
  // it gets a page with a recording exit rather than an exit 1 it cannot act on.
  console.log(stepLine({ ...echo, covered_by: '<msg-or-task-id>' }));
  console.log('');
  console.log(
    `msg:${named} is queued, but it is NOT open: head is msg:${headSid}. Triage runs ONE message at a time, in order — message is opened only once it reaches head, so nothing was checked out here and nothing was written.`,
  );
  console.log('');
  console.log(fencedMessage(row));
  console.log('');
  console.log('Two ways forward, and only two:');
  console.log(
    '  · Can you already SEE that this is covered — verbatim re-send, or ask existing task carries? Then say so, and you are done:',
  );
  console.log(`      {"page":"triage","message":"${named}","covered_by":"<msg-or-task-id>"}`);
  console.log(
    '    That links this message to what covers it and takes it out of queue. It is record, not checkout.',
  );
  console.log(
    `  · Otherwise there is nothing here for you to do. Report that and END YOUR TURN. Do NOT re-send this payload against msg:${headSid} — that message was served to another worker, and triaging it would be one worker draining two queue items.`,
  );
  console.log('');
  console.log(`Read what it follows: {"page":"chain","message":"${named}"}.`);
  return 0;
}

/**
 * `rule` on a triage call — the message states a STANDING RULE ("all testing must be black-box
 * only"), so it is filed into the topic index, where every task carrying the tag is briefed from
 * it, instead of dying with the message. The tag must be one the index carries or a new one that
 * follows `{"help":"topic"}` (`pickRuleTag`), and the text must open on a title line
 * (`ruleTextProblem`). Returns non-zero after printing the refusal; 0 once the entry is filed.
 */
async function fileTriageRule(
  db: Surreal,
  state: StepState,
  message: MessageRecord,
  pinned: boolean,
): Promise<number> {
  const msgSid = shortId(message.id);
  const echo = { page: 'triage', message: msgSid, rule: state.rule };
  const help = '{"help":"topic"} = how to pick tag and write text.';
  if (!pinned)
    return promptError(
      { page: 'triage', message: msgSid },
      '"rule" must pin message that states it — nothing was filed.',
      `Resend with "message": "${msgSid}".`,
      help,
    );
  if (typeof state.rule === 'string')
    return promptError(
      echo,
      '"rule" on triage is an object, not a line — nothing was filed.',
      'Send one {"tags","text","rule"} per rule.',
      help,
    );
  const rules =
    state.rule === undefined ? [] : Array.isArray(state.rule) ? state.rule : [state.rule];
  if (rules.length === 0)
    return promptError(
      echo,
      '"rule" is empty list — nothing was filed.',
      'Send one {"tags","text","rule"} per rule, or leave "rule" out.',
      help,
    );
  const existing = (await listTopicTags(db)).map(t => t.tag);
  // Every rule is checked before any is filed: a refusal on the third must not leave the first two
  // in the index while the message stays open, to be filed again on the retry.
  const known = [...existing];
  const aliases = await tagAliases(db);
  const checked: { tags: string[]; text: string; rule: string; olds: TopicRecord[] }[] = [];
  for (const [i, rule] of rules.entries()) {
    const which = rules.length > 1 ? `rule ${i + 1}: ` : '';
    // The scope the user picked on the Guidance tab rides on every entry split from the message.
    const asked = [
      ...(rule.tags ?? (rule.tag === undefined ? [] : [rule.tag])),
      ...(message.guidance_scope ?? []),
    ];
    if (asked.length === 0)
      return promptError(
        echo,
        `${which}no tag given. Nothing was filed.`,
        'Send "tags": ["<tag>", ...] — one or more.',
        help,
      );
    const tags: string[] = [];
    for (const tag of asked) {
      const picked = pickRuleTag(tag, known, aliases);
      if ('refused' in picked)
        return promptError(
          echo,
          `${which}${picked.refused} Nothing was filed.`,
          existing.length === 0
            ? 'Index has no tags yet — coin one broad subject, e.g. "test".'
            : `Tags index carries: ${existing.map(t => `"${t}"`).join(', ')}.`,
          help,
        );
      if (!tags.includes(picked.tag)) tags.push(picked.tag);
      if (!known.includes(picked.tag)) known.push(picked.tag);
    }
    const text = rule.text ?? '';
    const problem = ruleTextProblem(text);
    if (problem)
      return promptError(
        echo,
        `${which}${problem} Nothing was filed.`,
        'Send "text" as "<Title line>\n<the full rule>".',
        help,
      );
    const lineProblem = ruleLineProblem(rule.rule);
    if (lineProblem)
      return promptError(
        echo,
        `${which}${lineProblem} Nothing was filed.`,
        'Each rule is {"tags","text","rule"}.',
        help,
      );
    const mergeIds = rule.mergeWith ?? [];
    const olds = await Promise.all(mergeIds.map(id => findTopicEntryById(db, id)));
    const missing = mergeIds.filter((_, i) => !olds[i]);
    if (missing.length > 0)
      return promptError(
        echo,
        `${which}no topic entry ${missing.map(id => `"${id}"`).join(', ')} found. Nothing was filed.`,
        'Read tag back for entry ids: {"page":"topic","tag":"<tag>"}.',
        help,
      );
    if (mergeIds.length === 0 && rule.distinct !== true) {
      const overlaps = await findOverlappingEntries(db, { tags, text, rule: rule.rule });
      if (overlaps.length > 0) {
        console.log(stepLine(echo));
        console.log('');
        console.log(`⚠ ${which}likely restates existing rule(s) — nothing was filed:`);
        for (const line of overlaps.flatMap(topicEntryLines)) console.log(line);
        console.log('');
        console.log(
          `  Same rule: add "mergeWith":[${overlaps.map(e => JSON.stringify(shortId(e.id))).join(',')}] to that rule — one entry, every line and tag of both kept.`,
        );
        console.log('  Different rule: add "distinct":true to it.');
        return 1;
      }
    }
    checked.push({ tags, text, rule: rule.rule ?? '', olds: olds.filter(e => e !== undefined) });
  }
  if (message.guidance) {
    const dropped = guidanceDropped(
      message.text,
      checked.map(c => `${c.text}\n${c.rule}`).join('\n'),
    );
    if (dropped.length > 0)
      return promptError(
        echo,
        `entries drop ${dropped.length} instruction(s) of guidance — nothing was filed:\n${dropped.map(d => `    - ${d}`).join('\n')}`,
        "Keep every source, path, command, skip and never-rule from message: quote each `code` span verbatim and keep each line's words. Split into more entries rather than summarise.",
        help,
      );
  }
  for (const { tags, text, rule, olds } of checked) {
    // Guidance keeps its link to the message it was split from, so the Guidance tab can show the
    // entries together and regenerate them from adjusted words.
    const source = message.guidance ? message.id : undefined;
    if (olds.length > 0) {
      const merged = await mergeTopicEntries(db, olds, { tags, text, rule, source });
      console.log(
        `✓ rule merged into [${shortId(merged.id)}] "${topicTitle(merged)}" under ${quotedTags(merged)} — every line and tag kept.`,
      );
      continue;
    }
    const { entry, created } = await addTopicEntry(db, { tags, text, rule, source });
    const where = tags
      .map(tag =>
        existing.includes(tag)
          ? `existing tag "${tag}"`
          : isScopeTag(tag)
            ? `scope tag "${tag}"`
            : `NEW tag "${tag}"`,
      )
      .join(' + ');
    console.log(
      created
        ? `✓ rule filed under ${where} as [${shortId(entry.id)}] "${topicTitle(entry)}".`
        : `✓ rule already filed under ${where} as [${shortId(entry.id)}] — identical text, nothing written twice.`,
    );
  }
  return 0;
}

/**
 * `covered_by` — the recording exit. States that the pinned message repeats work that already
 * exists (an earlier message, or a task), and takes it out of the triage queue.
 *
 * Reachable for ANY unprocessed message including the head, because the measured duplicates
 * arrived BOTH ways: three copies queued behind their original, and a fourth that became the head
 * after the original was already triaged.
 */
async function runCoveredBy(db: Surreal, state: StepState): Promise<number> {
  const named = state.message ?? '';
  const target = (state.covered_by ?? '').trim();
  const echo = {
    page: 'triage',
    ...(named ? { message: named } : {}),
    covered_by: target,
    ...(state.role ? { role: state.role } : {}),
  };

  if (named === '') {
    return promptError(
      echo,
      '"covered_by" needs "message" pin — it records something ABOUT one message, so it has to name which.',
      'Send: {"page":"triage","message":"<the message you are dispositioning>","covered_by":"<what covers it>"}',
      '{"help":"triage"} = AC-first process.',
    );
  }
  const row = await findMessageByShortId(db, named);
  if (!row) {
    return promptError(
      echo,
      `no message msg:${named} exists — nothing was written.`,
      `Check id: {"page":"chain","message":"${named}"} prints any message that does exist.`,
      '{"help":"triage"} = AC-first process.',
    );
  }
  if (row.processed_at) {
    return promptError(
      echo,
      `msg:${named} is already processed — it left queue before this call, so there is nothing to disposition.`,
      `Read what landed: {"page":"chain","message":"${named}"}.`,
      '{"help":"triage"} = AC-first process.',
    );
  }

  const bare = target.replace(/^(msg|message|task):/, '');
  if (bare === '') {
    return promptError(
      echo,
      '"covered_by" must name message or task that already covers this one.',
      `Find it first — {"page":"chain","message":"${named}"} prints what this message follows, and {"page":"search","text":"<its words>"} finds task that may already carry it.`,
      '{"help":"triage"} = AC-first process.',
    );
  }
  if (bare === named) {
    return promptError(
      echo,
      'message cannot be covered by itself.',
      'Name EARLIER message it repeats, or task that carries work. If nothing covers it, it is real triage work and belongs to whoever is served it as head — do not disposition it here.',
      '{"help":"triage"} = AC-first process.',
    );
  }

  const original = await findMessageByShortId(db, bare);
  const task = original ? null : await findTaskByShortId(db, bare);
  if (!original && !task) {
    return promptError(
      echo,
      `"covered_by": "${target}" names neither message nor task that exists — nothing was written.`,
      'Quote id you have actually SEEN: msg:<id> from {"page":"chain"}, or task id from {"page":"search","text":"<its words>"}. Guessed id would file this message against work that is not there.',
      '{"help":"triage"} = AC-first process.',
    );
  }

  // Link to the TASKS as well as to the message, when the original already has some: that is what
  // makes the disposition legible from the task side, and `{"page":"chain"}` reads it back as
  // [processed] with the task named. `markProcessed: false` so the stamping stays in one place
  // below — a link during AC-first triage is not itself a verdict.
  const carriers = original ? await getTasksLinkingMessage(db, original.id) : [task!];
  for (const carrier of carriers) {
    await appendMessageToTask(db, carrier.id, row.id, { markProcessed: false });
  }
  if (original) await markMessageDuplicateOf(db, row.id, original.id);
  else await markMessageAddressed(db, row.id);

  console.log(stepLine(echo));
  console.log('');
  const coveredBy = original ? `msg:${shortId(original.id)}` : shortId(task!.id);
  console.log(
    `✓ msg:${named} recorded as covered by ${coveredBy} — linked, processed and addressed, so it is out of triage queue.`,
  );
  if (carriers.length > 0) {
    console.log(`  Now carried by: ${carriers.map(t => shortId(t.id)).join(', ')}.`);
  } else {
    console.log(
      `  ${coveredBy} carries no task yet — it is still queue's own work, and this message now points at it instead of demanding second run.`,
    );
  }
  console.log('');
  console.log('Nothing further is owed on this message. Report and end your turn.');
  console.log(
    `If this was wrong, put it back in queue: {"page":"retriage","messages":["${named}"],"confirm":true}.`,
  );
  return 0;
}

async function runTriage(db: Surreal, state: StepState): Promise<number> {
  // NATURAL ORDER, STRICTLY (spec msg 2th3mzhs): the ONLY processable message is the oldest
  // unprocessed one — the current head. Everything before it is processed by definition (prev
  // context via {"page":"chain"}); everything after it waits its turn. A pin that names any
  // other message is refused, so out-of-order verdicts are structurally impossible.
  const unprocessed = await listUnprocessedMessages(db);
  // A PINNED FINDING IS ITS OWN HEAD (msg i0oeepcyyew4ej7pw2ku): a parked finding never amends a
  // user message, so order does not bind it, and it must not wait behind a triage run on the head.
  const pinnedFinding =
    state.message === undefined
      ? undefined
      : unprocessed.find(m => m.author === 'agent' && shortId(m.id) === state.message);
  const message = pinnedFinding ?? unprocessed[0] ?? null;
  if (!message) {
    // A pin is a claim about WHICH message this verdict judges. With an empty pool there is no
    // head to match it against, so routing onward would print a work page while the verdict is
    // silently dropped — the caller reads success and the link is never written.
    if (state.message !== undefined) {
      return promptError(
        { page: 'triage' },
        `"message": "${state.message}" is not in unprocessed pool — nothing was triaged.`,
        `If it needs fresh verdict, send: {"page":"retriage","messages":["${state.message}"],"confirm":true}, then step '{}'.`,
        '{"help":"triage"} = AC-first process.',
      );
    }
    return runRouter(db, state); // nothing to triage — fall through to the router
  }

  const msgSid = shortId(message.id);

  // The RECORDING EXIT (task xd0zgmz4bs20yd4nnght), and the one triage write that does not need
  // the message to be the head: `covered_by` states that this message repeats work that already
  // exists. It is deliberately reachable for ANY unprocessed message, including the head — the
  // measured case had a duplicate arrive as the head after its original was already triaged.
  if (state.covered_by !== undefined) return await runCoveredBy(db, state);

  if (state.message !== undefined && state.message !== msgSid) {
    return await answerOffHeadMessage(db, state, msgSid);
  }
  const pinned = state.message !== undefined;

  // ONE LANE PER MESSAGE. Triage is head-only, so two lanes asking at once both used to be handed
  // this very row and both triaged it — measured 2026-09-15, where the second pass copied criteria
  // 1 and 2 onto task l4v3ngx5jx13ugcqc163 as criteria 3 and 4. There is no other message to offer
  // the loser (everything behind the head is processed, everything ahead of it waits), so the
  // loser is REFUSED. A probe never claims, for the same reason it never stamps the heartbeat.
  if (state.probe !== true) {
    const claim = await claimMessageForTriage(db, message.id);
    if (claim.byUser === true) {
      return promptError(
        { page: 'triage', message: msgSid },
        `msg:${msgSid} was taken over by user to edit it. Nothing was written.`,
        'Return: it comes back to triage queue when user sends it back, with their new words.',
        '{"help":"triage"} = AC-first process.',
      );
    }
    if (!claim.held) {
      const heldFor = claim.since
        ? ` — checked out ${Math.max(0, Math.round((Date.now() - msOf(claim.since)) / 60000))} min ago`
        : '';
      return promptError(
        { page: 'triage', message: msgSid },
        `msg:${msgSid} is checked out to another triage lane${heldFor}. Nothing was written.`,
        'Return and let that lane finish: queue is worked one message at a time, and head is the only processable message, so there is nothing else to pick up.',
        `Checkout lapses after ${Math.round(TRIAGE_LEASE_MS / 60000)} minutes of silence, and any lane may take it then — dead lane cannot hold queue.`,
      );
    }
  }

  // Validate acs shape early — a malformed board corrupts everything downstream.
  if (state.acs !== undefined) {
    if (
      !Array.isArray(state.acs) ||
      state.acs.some(a => typeof a !== 'string' || a.trim() === '')
    ) {
      return promptError(
        { page: 'triage', message: msgSid },
        '"acs" must be array of non-empty strings.',
        'Example: {"page":"triage","message":"<id>","acs":["story renders fire icon","hover shows tooltip"]}',
        '{"help":"acs"} = AC-first: list all independently verifiable outcomes.',
      );
    }
    const vague = unprovableAcRefusal({ page: 'triage', message: msgSid }, state.acs);
    if (vague !== undefined) return vague;
  }
  // A standing rule the message states goes to the topic index — filed before the verdict so a
  // refused tag or title stops the call with nothing written.
  if (state.rule !== undefined) {
    const code = await fileTriageRule(db, state, message, pinned);
    if (code !== 0) return code;
  }
  // The board is ON RECORD, not in-request. A call that states `acs` writes them to the message;
  // a call that omits them reads the recorded board back, so a triage run states its board once
  // and every later verdict is judged against the whole thing. `acs: []` is the zero-work claim,
  // not a board — it is never recorded, so it can never be rehydrated into a later call.
  if (state.acs !== undefined && state.acs.length > 0) {
    // A board that is already ON RECORD is not overwritten on a caller's say-so. The caller
    // computed its `ac:N` mapping from the list IT typed, while every verdict is judged against
    // the stored one — so a stored board with different wording, or merely a different ORDER,
    // attaches criteria to the wrong tasks and nothing on screen says so (measured twice:
    // uirqtxe3fwcainre9o60, notes dx3b6188/dx39d3bf). A DIFFERING resubmission is refused and the
    // refusal prints the stored board numbered, because those numbers are the ones about to be
    // used. An IDENTICAL resubmission is not a conflict — it would write what is already there —
    // and `acsReplace` is the explicit way through.
    const stored = message.acs;
    const differs =
      stored !== undefined &&
      stored.length > 0 &&
      (stored.length !== state.acs.length || stored.some((a, i) => a !== state.acs?.[i]));
    if (differs && state.acsReplace !== true) {
      const onRecord = await getTasksLinkingMessage(db, message.id);
      const storedResolved = mergeResolved({}, coveredAcs(stored, onRecord));
      const code = promptError(
        triageEcho(msgSid, { ...state, acs: stored, resolved: storedResolved }),
        `msg:${msgSid} already carries ${stored.length} AC(s) — ${storedResolved.length} resolved. Board below is one every verdict is judged against; the ${state.acs.length} you sent were NOT recorded.`,
        'Resolve STORED ACs by their numbers below — re-derive your "ac":N mapping from them, not from list you typed.',
        '{"help":"triage"} = AC-first: board is on record, indices address it.',
        `To overwrite it anyway: {"page":"triage","message":"${msgSid}","acs":[...],"acsReplace": true}`,
      );
      console.log('');
      console.log(renderAcBoard(stored, storedResolved));
      return code;
    }
    if (differs) {
      // Announced, and the discarded board is printed: any `ac:N` mapping in flight was computed
      // against it, so replacing it in silence is the same renumbering harm one step later.
      console.log(
        `AC board REPLACED — ${stored.length} criteri${stored.length === 1 ? 'on' : 'a'} discarded:`,
      );
      stored.forEach((ac, i) => {
        console.log(`  ${i + 1}. ${ac}`);
      });
      console.log('');
    }
    await saveMessageAcs(db, message.id, state.acs);
    reportEffect(
      `AC board recorded — ${state.acs.length} criteri${state.acs.length === 1 ? 'on' : 'a'}`,
    );
  } else if (state.acs === undefined && message.acs !== undefined) {
    state.acs = message.acs;
  }

  // Resolution is read back from the tasks this message has accumulated, then unioned with the
  // call's own `resolved` claim — so an AC a task already covers can never read unresolved again.
  const linkedTasks = await getTasksLinkingMessage(db, message.id);
  const covered = coveredAcs(state.acs ?? [], linkedTasks);
  // A criterion routed to another folder's tracker is resolved here: its task lives there.
  const transferredAcs = new Set((message.transferred ?? []).map(t => t.ac));
  const resolved = [...new Set([...mergeResolved(state, covered), ...transferredAcs])];
  if (state.acs !== undefined && resolved.some(n => n > state.acs!.length)) {
    return promptError(
      triageEcho(msgSid, { ...state, resolved: [] }),
      `"resolved" index ${resolved.find(n => n > state.acs!.length)} exceeds ${state.acs.length} AC(s).`,
      `Resend STEP JSON from last response — it has correct "resolved" list. Use "resolved": [${state.acs.map((_, i) => i + 1).join(',')}] to mark all done at once.`,
      '{"help":"triage"} = resolved tracks which ACs have tasks.',
    );
  }

  // acs: [] — zero-work claim. "message" is REQUIRED: the agent must explicitly pin which message
  // is being declared no-work. This prevents ambiguity when multiple messages are in the queue.
  if (state.acs !== undefined && state.acs.length === 0) {
    if (!state.message) {
      return promptError(
        { page: 'triage' },
        '"acs": [] requires explicit "message" pin.',
        'Send message id of message you are claiming has no work. It looks like: {"page":"triage","message":"<id>","acs":[],"no_work":true,"reason":"<why>"}',
        '{"help":"triage"} = AC-first. {"help":"acs"} = indexing.',
      );
    }
    if (state.no_work === true) {
      // WHY, AND WHO. MEASURED 2026-09-09 (task 2lbdtfvslfwx6cmsge1u): this verdict used to write
      // nothing but the two timestamps every other consuming path writes, so a message
      // legitimately dispositioned was byte-identical on the record to one destroyed without
      // triage — the whole reason the loss on xd0zgmz4bs20yd4nnght took three passes and two wrong
      // causal stories. The reason is REQUIRED here (unlike on `fulfillment`, where the per-AC
      // checks carry the argument): a zero-work claim rests on nothing else at all.
      const why = state.reason?.trim();
      if (!why) {
        return promptError(
          { page: 'triage', message: msgSid, acs: [], no_work: true },
          'zero-work verdict must state its "reason" — nothing was recorded.',
          `Say WHY this message owes no outcome: ${resendLine({ page: 'triage', message: msgSid, acs: [], no_work: true, reason: '<why this message owes no work>' })}. It is the only thing that will distinguish this message from one destroyed without triage.`,
          '{"help":"triage"} = AC-first process.',
        );
      }
      const unfiled = await refuseUnfiledGuidance(db, message, {
        page: 'triage',
        message: msgSid,
        acs: [],
        no_work: true,
        reason: why,
      });
      if (unfiled !== undefined) return unfiled;
      const owed = refuseOwedTask(message, {
        page: 'triage',
        message: msgSid,
        acs: [],
        no_work: true,
        reason: why,
      });
      if (owed !== undefined) return owed;
      await markMessageProcessed(db, message.id);
      await markMessageAddressed(db, message.id);
      await recordMessageVerdictReason(db, message.id, why);
      await recordMessageVerdictBy(db, message.id, state.role ?? 'unstated');
      reportEffect('zero-work close — message processed + addressed, no task');
      // Echoed AFTER every refusal above, and BEFORE the router below: the verdict's own STEP
      // line makes `pageOutput(stdout,'triage')` attributable, while the router's line stays LAST
      // so `lastStepState()` still hands the caller the page it was routed to.
      console.log(
        stepLine({ page: 'triage', message: msgSid, acs: [], no_work: true, reason: why }),
      );
      console.log(`✓ msg:${msgSid} — zero-work verdict recorded (processed + addressed).`);
      const leftover = await listUnprocessedMessages(db);
      if (leftover.length > 0) {
        console.log('');
        console.log(
          '⚠ There are still unprocessed messages — likely your response was captured as new message.',
        );
        console.log("  If you're in loop, send {} to see what system expects next, or use");
        console.log('  direct page like {"page":"capture"} or {"help":"ops"} to bypass triage.');
      }
      console.log('');
      return runRouter(db, state);
    }
    return await noWorkPage(db, message, msgSid);
  }

  if (state.triage === undefined) {
    await renderTriagePage(db, message, state);
    return 0;
  }
  // Unreachable through the CLI: StepSchema declares `triage` as Type.Enum(done|extract|link),
  // and validateStepRequest — at the top of runStep, the module's ONLY entry (every handler is
  // dispatched with that same validated state object, never a synthesized one) — rejects any
  // other value with the shared enum renderer before a runner is entered. Measured 2026-09-06:
  // {"page":"triage","triage":"bogus"} prints `"triage": "bogus" is not valid. / Use one of:
  // done, extract, link.` Kept rather than deleted because it is not shape-identical to that
  // path (it re-renders the triage page first) and it is the only runtime use of TRIAGE_VALUES,
  // which would otherwise be a second copy of the enum with nothing pinning it to the schema.
  if (!TRIAGE_VALUES.has(state.triage)) {
    await renderTriagePage(db, message, state);
    console.log('');
    return promptError(
      { page: 'triage', message: msgSid },
      `"triage": "${state.triage}" is not valid.`,
      'Use "extract" to create new task, "link" to reference existing one, or "done" to finish.',
      '{"help":"triage"} = AC-first process. {"help":"extract"} = fields.',
    );
  }
  // EVERY triage write requires the pinned message id — it only comes from having been shown
  // the page, so a blind verdict on an unseen message is structurally impossible.
  if (!pinned) {
    return promptError(
      { page: 'triage', message: msgSid },
      'triage verdict must pin message it judges.',
      'Send step \'{}\' first, read message, then answer with returned STEP JSON (it carries "message" field).',
      '{"help":"triage"} = AC-first process.',
    );
  }
  // ...and the AC board must exist before any task work. `state.acs` is the board ON RECORD by
  // now (rehydrated from the message above), so this no longer means "acs are in this request" —
  // it means "acs have been stated for this message at least once". Undefined here is the one
  // encoding of never-stated, which keeps a blind verdict structurally impossible.
  if (state.acs === undefined) {
    await renderTriagePage(db, message, state);
    console.log('');
    return promptError(
      { page: 'triage', message: msgSid },
      'extract ACs first — no task work before "acs": [...] is on table.',
      'Send: {"page":"triage","message":"<id>","acs":["AC 1","AC 2",...]}',
      '{"help":"triage"} explains AC-first. {"help":"extract"} = per-AC fields.',
    );
  }
  const acs = state.acs;

  if (state.triage === 'done') {
    const unresolvedIdx = acs.map((_, i) => i + 1).filter(n => !resolved.includes(n));
    if (unresolvedIdx.length > 0) {
      // Allow bulk pre-resolve via "resolved" — the agent can send all AC indices at once if
      // every AC maps to work already done externally (no new tasks needed per AC).
      // In that case, offer "resolved": [1,2,3,...] to mark them all done.
      await renderTriagePage(db, message, state);
      console.log('');
      if (resolved.length === 0) {
        await renderTriagePage(db, message, state);
        console.log('');
        return promptError(
          { page: 'triage', message: msgSid, triage: 'done' },
          '"done" refused — no ACs resolved.',
          `If every AC was completed externally (no new task per AC), re-send with "resolved": [${acs.map((_, i) => i + 1).join(',')}],"confirm":true to mark all done at once. Otherwise resolve each AC first.`,
          '{"help":"triage"} = AC-first.',
        );
      } else {
        await renderTriagePage(db, message, state);
        console.log('');
        return promptError(
          { page: 'triage', message: msgSid, triage: 'done' },
          `"done" refused — AC(s) ${unresolvedIdx.join(', ')} have no task yet.`,
          `Resolve every AC (extract or link) first, then re-send "done". Or use "resolved": [${acs.map((_, i) => i + 1).join(',')}],"confirm":true to bulk-mark done.`,
          '{"help":"triage"} = AC-first.',
        );
      }
    }
    // SILENT SHORTFALL (msg behind oab1o9e3tj5zrcloxpa7). `resolved` is a CLAIM; `covered` is
    // what a task actually carries. An index in the first but not the second closes the AC on the
    // caller's word alone — no task holds that demand afterwards, and the message leaves the pool,
    // so the AC cannot be resolved later either ("message is wrong — current head is …"). That
    // happened live: five ACs, three linked to a task, the page's own offered
    // {"triage":"done","resolved":[…]} shortcut swallowed 4 and 5, and the task read `ACs (3)`
    // with nothing said. The shortcut stays (work genuinely finished externally needs no task),
    // but it is now STATED, never inherited: the ACs no task carries are named and the call must
    // come back with "confirm":true. Announce before the write, same as the merge gate above.
    const claimedOnly = resolved.filter(n => !covered.has(n) && !transferredAcs.has(n));
    if (claimedOnly.length > 0 && state.confirm !== true) {
      await renderTriagePage(db, message, state);
      console.log('');
      return promptError(
        { page: 'triage', message: msgSid, triage: 'done', resolved, confirm: true },
        `"done" refused — AC(s) ${claimedOnly.join(', ')} are resolved by your "resolved" claim alone; no task carries them.`,
        `Nothing would track ${claimedOnly.length === 1 ? 'that demand' : 'those demands'} once message leaves queue. Give ${claimedOnly.length === 1 ? 'it' : 'each'} task first ({"page":"triage","message":"${msgSid}","ac":${claimedOnly[0]},"triage":"extract"|"link",...}) — or, if work is genuinely finished with no task needed, re-send this call with "confirm":true to record that on your word.`,
        '{"help":"triage"} = AC-first. {"help":"acs"} = indexing.',
      );
    }
    // A message with criteria and no linked task is not triaged: `requeueUntaskedMessages` would
    // send it straight back, so the verdict is refused here instead of looping through the queue.
    if (linkedTasks.length === 0 && !message.transferred_at) {
      return promptError(
        { page: 'triage', message: msgSid, triage: 'done' },
        `"done" refused — msg:${msgSid} has ${acs.length} criteri${acs.length === 1 ? 'on' : 'a'} and no linked task, so none of its work would be filed.`,
        `Give each criterion task ({"page":"triage","message":"${msgSid}","ac":1,"triage":"extract"|"link",...}), or, if message owes no work, close it explicitly: {"page":"triage","message":"${msgSid}","acs":[],"no_work":true,"reason":"<why>"}.`,
        '{"help":"triage"} = AC-first.',
      );
    }
    const unfiled = await refuseUnfiledGuidance(db, message, {
      page: 'triage',
      message: msgSid,
      triage: 'done',
    });
    if (unfiled !== undefined) return unfiled;
    await markMessageProcessed(db, message.id);
    const linked = await getTasksLinkingMessage(db, message.id);
    reportEffect(`"done" verdict — message processed, ${acs.length} AC(s) resolved`);
    console.log(stepLine({ page: 'triage', message: msgSid, triage: 'done' }));
    console.log(
      `✓ msg:${msgSid} triage finished — ${acs.length} AC(s) resolved, ${linked.length} linked task(s).`,
    );
    if (claimedOnly.length > 0) {
      console.log(
        `⚠ AC(s) ${claimedOnly.join(', ')} closed on your word — no task carries them. If that was wrong: {"page":"retriage","messages":["${msgSid}"],"confirm":true}`,
      );
    }
    console.log('');
    // The TRIAGE lane does NOT stop on `complete` — it stops here: the harness SIGTERMs the run
    // once this write takes the message out of the queue (`enforceClaim` in triage-supervisor.ts),
    // so the triage prompt tells workers to file obstacles before this call. A run the harness does
    // not supervise still reads on, so the prompt is printed AFTER the router has
    // rendered, which is what makes it the last thing this lane reads. `printObstaclePrompt` is
    // once-per-request, so the router's own copy (the lane-clear branches) does not double it.
    const routed = await runRouter(db, state);
    printObstaclePrompt();
    return routed;
  }

  // extract / link — both resolve exactly ONE named AC.
  if (
    state.ac === undefined ||
    !Number.isInteger(state.ac) ||
    state.ac < 1 ||
    state.ac > acs.length
  ) {
    await renderTriagePage(db, message, state);
    console.log('');
    return promptError(
      { page: 'triage', message: msgSid, triage: state.triage },
      `"ac": must be integer 1..${acs.length}.`,
      `Add "ac": <1..${acs.length}> to tell us which AC this ${state.triage} resolves. If stuck, send step '{}'.`,
      '{"help":"triage"} = AC-first. {"help":"acs"} = indexing.',
    );
  }
  // Already resolved by a bare `resolved` claim — no task carries it, so there is nothing to
  // merge into and re-resolving it is a protocol mistake. An AC a TASK covers falls through
  // instead: extract OFFERS to fold into that task (the merge gate below), link re-links it
  // idempotently.
  if (resolved.includes(state.ac) && !covered.has(state.ac)) {
    await renderTriagePage(db, message, state);
    console.log('');
    return promptError(
      { page: 'triage', message: msgSid, ac: state.ac },
      `AC ${state.ac} is already resolved.`,
      "Pick unresolved AC from board above. Send step '{}' to re-read it.",
      '{"help":"triage"} = AC-first.',
    );
  }

  if (state.triage === 'link') {
    const ids = normalizeList(state.tasks);
    if (ids.length === 0) {
      console.log(stepLine({ ...triageEcho(msgSid, state), ac: state.ac, triage: 'link' }));
      console.log('');
      console.log(
        `Step: link — which existing task(s) cover AC ${state.ac}: "${acs[state.ac - 1]}"?`,
      );
      console.log(
        'Add "tasks": ["<task-id>", ...] (JSON array of short ids; "task:" prefix ok) and re-send.',
      );
      return 0;
    }
    const targets: TaskRecord[] = [];
    for (const id of ids) {
      const task = await findTaskByShortId(db, id.replace(/^task:/, ''));
      if (!task) {
        return promptError(
          { ...triageEcho(msgSid, state), ac: state.ac, triage: 'link' },
          `task "${id}" not found — nothing linked (all-or-nothing).`,
          'Check short id. Use {"page":"search","query":"..."} to find tasks.',
          '{"help":"link"} = linking rules.',
        );
      }
      targets.push(task);
    }
    // markProcessed: false — a link resolves ONE AC; the message stays the current unprocessed
    // head until the explicit "done" verdict closes the full board.
    for (const task of targets) {
      await appendMessageToTask(db, task.id, message.id, { markProcessed: false });
      // A link widens the contract: this existing task now also owes AC N of this message — but
      // a REPEATED re-ask restating an outcome the task already owes (worded differently each
      // time the triage board is hand-typed, see `acKey`) must ENRICH that one AC, not append a
      // word-variant paraphrase beside it (task hjgbyv256knbd2d0l4cg). Measured live: the same
      // one-word re-ask sent three times left the target carrying three criteria for one demand,
      // and the completion gate then asked the executor the same question three times.
      //
      // The collapse is gated on the task ALREADY CARRYING THIS EXACT MESSAGE TEXT, not on
      // similarity alone, and that gate is what makes it safe. Semantic similarity on its own
      // over-collapses: the five criteria of ONE board are frequently near-identical to an
      // embedding model ("ac one" / "ac two", "retry after 3 failures" / "retry after 5
      // failures") while being five genuinely different demands. A repeat of the SAME message
      // text is a different animal — it is the user asking again, so the board behind it is a
      // retyping of a board this task already answered, and nothing new is being asked.
      //
      // THIS message is excluded from the comparison, and that exclusion is load-bearing: a link
      // adds the message to the task, so from AC 2 onwards a single board would otherwise find
      // its own text already there and read as a repeat of itself.
      const priorTexts = new Set(
        (await getMessagesForTask(db, task.id))
          .filter(m => m.id.toString() !== message.id.toString())
          .map(m => acKey(m.text)),
      );
      const reAsk = priorTexts.has(acKey(message.text));
      // The restated wording is kept as an ALIAS rather than dropped: coverage is read back off
      // the task by `coveredAcs`, which is sync and model-free, so a wording that appears nowhere
      // on the task would read as an uncovered AC on the next render and `"triage":"done"` would
      // refuse it as a bare claim.
      const covering = reAsk
        ? await findRestatedAcDeep(task.acs ?? [], acs[state.ac - 1])
        : findRestatedAc(task.acs ?? [], acs[state.ac - 1]);
      if (covering === undefined) {
        await appendAcToTask(db, task.id, acs[state.ac - 1]);
      } else {
        await appendAcAliasToTask(db, task.id, acs[state.ac - 1]);
        // An alias asks nothing new: a notice here forced a reconcile and `acknowledgeReview` on
        // a criterion the holder already owed (audit 2026-10-24).
        continue;
      }
      // Triage may be running in PARALLEL with execution: a task somebody is working right now
      // just acquired a new requirement, and its agent is mid-flight with the old one. The line
      // is the same for every AC of this message, so `stampChangeNotice` keeps one copy.
      await notifyRunningAgent(
        db,
        task,
        state,
        `msg:${msgSid} was linked to this task while you were working it: "${clampNotice(message.text)}". ` +
          `New AC — reconsider title/summary/tags: {"page":"revise","task":"${shortId(task.id)}",...}.`,
        // The triage PAGE is the lane, whatever `role` the caller sent (older triage callers send
        // none) — this write can never be the holder's own.
        'triage',
      );
    }
    reportEffect(`link — AC ${state.ac} attached to ${targets.map(t => shortId(t.id)).join(', ')}`);
    const nextState = { ...state, resolved: [...resolved, state.ac] };
    await renderTriagePage(
      db,
      message,
      nextState,
      `✓ AC ${state.ac} resolved — linked ${targets.map(t => `${shortId(t.id)} "${orderText(t)}"`).join(', ')}. ` +
        'New AC can change what task IS, not just what it must do — reconsider title/summary/tags ' +
        'and, if AC no longer fits them, revise: {"page":"revise","task":"<short-id>","body":"...",' +
        '"summary":"...","tags":["..."]}. Never silent/automatic (see {"help":"contract"}).',
    );
    return 0;
  }

  // triage: "extract"

  const carried: Record<string, unknown> = {
    ...triageEcho(msgSid, state),
    ac: state.ac,
    triage: 'extract',
  };
  for (const f of [
    'ask',
    'verify',
    'summary',
    'type',
    'tags',
    'tagDescriptions',
    'constraints',
  ] as const) {
    if (state[f] !== undefined) carried[f] = state[f];
  }

  // MERGE, ENRICH EXISTING (user directive, msg g7bikfswso0atvpi6i1s). If a live task is already
  // contracted to this exact AC — a re-ask of the same demand, or a second pass over the same
  // board — extracting again would mint a paraphrase beside it and inflate the open count with
  // work that does not exist. Fold this call into that task instead: link it to this message,
  // append the AC, and enrich its notes with whatever wording this call added. One record stands.
  // The fold is no longer automatic — it is offered, then taken on the caller's word (below).
  const exact = [
    ...(covered.get(state.ac) ?? []),
    ...(await findTasksCoveringAc(db, acs[state.ac - 1])),
  ];
  // The exact AC match alone let a reworded re-ask through: "Fix five failing task-page story
  // tests" and "Fix 6 failing task-page story tests" named the same stories, shared no AC string,
  // and both were extracted (msg nc0741nd0on03xmnv2d9). So the ask is also searched semantically
  // over LIVE tasks, on `capture`'s threshold — that pair scores 0.81 on the real embedder.
  const similarity = new Map<string, number>();
  if (state.ask !== undefined && String(state.ask).trim() !== '') {
    for (const r of await searchTasks(db, String(state.ask), 5)) {
      if (!Number.isFinite(r.similarity) || r.similarity < SEMANTIC_DUPLICATE_THRESHOLD) continue;
      if (!isLiveState(r.task.state)) continue;
      similarity.set(r.task.id.toString(), r.similarity);
      exact.push(r.task);
    }
  }
  const existing = exact.filter(
    (t, i, all) => all.findIndex(o => o.id.toString() === t.id.toString()) === i,
  );
  const acMatched = existing.some(t => !similarity.has(t.id.toString()));
  // ANNOUNCE BEFORE THE WRITE (msg 4s67bpl9ai9s2hsp5587). The fold is a judgement about task
  // IDENTITY, and the lookup behind it cannot make one: `findTasksCoveringAc` is an EXACT
  // normalized-string match, so a task that happens to restate one line of a wider ask absorbs a
  // purpose-written body whose scope that task's own text may declare out of bounds. That
  // happened — silently, on the first `extract`, to ~4000 characters of task body. So the first
  // extract onto a covered AC REPORTS what it would fold into, which AC that closes and which
  // stay open, and writes NOTHING; the caller picks. Same gate, same `duplicateAction` /
  // `duplicateTarget` vocabulary as `capture`'s duplicate report, so there is one thing to learn.
  if (existing.length > 0 && state.duplicateAction === undefined) {
    const states = await effectiveStatesFor(db, existing);
    const stillOpen = acs.map((_, i) => i + 1).filter(n => n !== state.ac && !resolved.includes(n));
    console.log(stepLine({ ...carried, ...(state.confirm ? { confirm: state.confirm } : {}) }));
    console.log('');
    console.log(
      acMatched
        ? `⚠ AC ${state.ac} ("${acs[state.ac - 1]}") is already contract of live task — nothing was written:`
        : `⚠ Possible duplicate: ask of AC ${state.ac} overlaps live task — nothing was written:`,
    );
    for (const t of existing) {
      const alsoCovers = [...covered.entries()]
        .filter(
          ([n, hits]) => n !== state.ac && hits.some(h => h.id.toString() === t.id.toString()),
        )
        .map(([n]) => n);
      console.log(
        `  ${shortId(t.id)}  [${states.get(t.id.toString()) ?? t.state}] "${orderText(t)}"` +
          (similarity.has(t.id.toString())
            ? `  (similarity ${similarity.get(t.id.toString())!.toFixed(2)})`
            : '') +
          (alsoCovers.length > 0
            ? `  (also covers AC ${alsoCovers.join(', ')} of this board)`
            : ''),
      );
    }
    console.log('');
    console.log(
      `Merge resolves ONLY AC ${state.ac} of this message — ` +
        (stillOpen.length > 0
          ? `AC(s) ${stillOpen.join(', ')} stay open, and message stays in queue until "done".`
          : 'it is last unresolved AC, and message still needs "done" to close.'),
    );
    console.log('');
    console.log('Choose one — merge is judgement about task identity, never automatic:');
    // SERIALISED, never interpolated — the same fix `capture`'s gate carries below, ported here
    // because this twin was left live (task q4k8r860alk5kmz3y1j3). These lines are meant to be
    // pasted back verbatim, and they used to abbreviate the shared fields to `...same fields...`,
    // which is not JSON at all under any ask; a hand-built `${state.ask}` would not do either,
    // since one double quote in the ask stops the whole suggestion being JSON. `confirm` is
    // asserted, not echoed: this gate is reachable without it, but every suggestion below is a
    // decision to write, which extract will not do unconfirmed.
    const suggest = { ...carried, confirm: true };
    for (const [label, action] of [
      ['Merge + enrich: ', 'merge'],
      ['Create anyway:  ', 'create'],
    ] as const) {
      console.log(
        `  ${label} ${JSON.stringify({
          ...suggest,
          duplicateAction: action,
          ...(action === 'create' ? {} : { duplicateTarget: '<short-id above>' }),
        })}`,
      );
    }
    console.log(
      `  Link only:       {"page":"triage","message":"${msgSid}","ac":${state.ac},"triage":"link","tasks":["<short-id above>"]}`,
    );
    console.log('{"help":"extract"} = fields. {"help":"link"} = linking rules.');
    return 0;
  }

  // The caller has read the report and chosen. "create" falls through to a normal extract; "merge"
  // must NAME the task it folds into, which is what makes the merge a stated decision rather than
  // an inference — and it can only name one the report listed.
  if (existing.length > 0 && state.duplicateAction !== 'create') {
    if (state.duplicateAction === 'link') {
      return promptError(
        carried,
        '"duplicateAction":"link" is not triage verb — linking has its own one.',
        `Send: {"page":"triage","message":"${msgSid}","ac":${state.ac},"triage":"link","tasks":["<short-id>"]}`,
        '{"help":"link"} = linking rules.',
      );
    }
    if (state.duplicateTarget === undefined || String(state.duplicateTarget).trim() === '') {
      return promptError(
        carried,
        '"duplicateAction":"merge" needs "duplicateTarget":"<short-id>".',
        `Name task this AC folds into: ${existing.map(t => shortId(t.id)).join(', ')}.`,
        '{"help":"extract"} = per-AC fields.',
      );
    }
    const wanted = String(state.duplicateTarget).replace(/^task:/, '');
    const target = existing.find(t => shortId(t.id) === wanted);
    if (!target) {
      return promptError(
        carried,
        `duplicateTarget "${state.duplicateTarget}" is not one of task(s) covering AC ${state.ac} — nothing was merged.`,
        `Merge into one of: ${existing.map(t => `${shortId(t.id)} "${orderText(t)}"`).join(', ')}. To extract new task as asked instead, send "duplicateAction":"create".`,
        '{"help":"extract"} = per-AC fields.',
      );
    }
    const nuance = (['ask', 'verify', 'summary', 'constraints'] as const)
      .filter(f => state[f] !== undefined && String(state[f]).trim() !== '')
      .map(f => `  ${f}: ${state[f]}`)
      .join('\n');
    const note = noteBlock({
      text: `Re-asked by msg:${msgSid} (AC ${state.ac}: "${acs[state.ac - 1]}")${nuance ? `\n${nuance}` : ''}`,
    });
    await appendMessageToTask(db, target.id, message.id, { markProcessed: false });
    await appendAcToTask(db, target.id, acs[state.ac - 1]);
    await updateTaskFields(db, target.id, {
      dx_notes: target.dx_notes ? `${target.dx_notes}\n${note}` : note,
    });
    await notifyRunningAgent(
      db,
      target,
      state,
      `msg:${msgSid} re-asked this task's AC while you were working it: "${clampNotice(message.text)}". ` +
        `Widened AC — reconsider title/summary/tags: {"page":"revise","task":"${shortId(target.id)}",...}.`,
      'triage',
    );
    reportEffect(`extract — AC ${state.ac} merged into existing ${shortId(target.id)}`);
    await renderTriagePage(
      db,
      message,
      { ...state, resolved: [...resolved, state.ac] },
      `✓ AC ${state.ac} resolved — merged into existing ${shortId(target.id)} "${orderText(target)}" and enriched it (no duplicate created). ` +
        'Re-ask can widen what task IS, not just what it must do — reconsider title/summary/tags ' +
        'and, if it no longer fits, revise: {"page":"revise","task":"<short-id>","body":"...",' +
        '"summary":"...","tags":["..."]}. Never silent/automatic (see {"help":"contract"}).',
    );
    return 0;
  }

  // Unreachable through the CLI: `type` is a Type.Enum(feedback|task) in StepSchema, so
  // validateStepRequest rejects anything else at runStep's entry with the shared enum renderer.
  // Measured 2026-09-06: {"page":"capture","type":"bug"} prints `"type": "bug" is not valid. /
  // Use one of: feedback, task.` — this branch never runs. Kept as the drift backstop: the schema
  // enum and TYPE_TO_STATE are two independent copies of the same value list, and a value added
  // to the schema alone would make TYPE_TO_STATE[type] undefined, silently writing a task with
  // no state instead of erroring here.
  if (state.type !== undefined && !(state.type in TYPE_TO_STATE)) {
    return promptError(
      carried,
      `"type": "${state.type}" is not valid.`,
      'Use "task" or "feedback" (default "task").',
      '{"help":"extract"} = per-AC fields.',
    );
  }

  const REQUIRED: { field: 'ask' | 'summary' | 'verify'; prompt: string }[] = [
    { field: 'ask', prompt: 'ask — task in one sentence (their words, maximal fidelity).' },
    {
      field: 'verify',
      prompt:
        'verify — done-when: NAME exact target artifact + evidence (story id/URL/file+command — surface user is looking at).',
    },
    { field: 'summary', prompt: 'summary — ~10 words, search-friendly.' },
  ];
  for (const { field, prompt } of REQUIRED) {
    const value = state[field];
    if (value === undefined || String(value).trim() === '') {
      console.log(stepLine(carried));
      console.log('');
      console.log(
        `Step: extract (AC ${state.ac}: "${acs[state.ac - 1]}") — field "${field}" needed.`,
      );
      console.log(performed(state, ['ask', 'verify', 'summary', 'type', 'tags', 'constraints']));
      console.log(prompt);
      const tagLine = await renderTagFreq(db, state.showTagDescriptions);
      if (tagLine) console.log(tagLine);
      console.log(
        'Tags: tag = reusable TOPIC many tasks share, never task, id or one-off detail. REUSE existing. New when none fit: one or two lowercase words ("webview", "worker-registry"). Zero OK. "showTagDescriptions": true = list with meanings.',
      );
      console.log('{"help":"tags"} = rules and best practices.');
      console.log(
        'Optional: "type" ("task"|"feedback"), "tags" (["tag-a", "tag-b"]), "constraints", "folder" (AC belongs to another project folder) — then "confirm": true.',
      );
      return 0;
    }
  }

  const summaryRefused = summaryRefusal(carried, state.summary);
  if (summaryRefused !== undefined) return summaryRefused;
  const filesRefused = filesOutsideRootRefusal(carried, state.files);
  if (filesRefused !== undefined) return filesRefused;

  // USER REPORT (msg c3xp4jj7hy6nyjo94ot6): a parked finding belongs to the task it was found
  // during — filed there as a finding, it runs before that task and before all other work. USER
  // RULING (msg mf3yopx5oky7o3yb0rif): it NEVER lands at root. An archived origin hands it to the
  // nearest live ancestor (`findingHome`); a finding with no task left to sit under is refused.
  const findingOf =
    message.finding_kind && message.task_context
      ? await findingHome(db, message.task_context)
      : undefined;
  if (message.finding_kind && !findingOf) {
    return promptError(
      carried,
      `msg:${msgSid} is a parked finding with no task it was found during — a finding is never filed at root.`,
      'Link it to the user ticket it belongs to ("triage":"link","tasks":["<id>"]) or close it with "no_work": true and a "reason".',
      '{"help":"extract"} = per-AC fields.',
    );
  }

  const tags = normalizeList(state.tags);
  const type = state.type ?? 'task';
  // The folder the criterion belongs to: another tracker takes it, one with no tracker is noted on
  // a local task — filed without asking.
  const here = resolve(stepProjectRoot());
  const named = state.folder?.trim() ? resolve(here, state.folder) : undefined;
  const routeTo = named && named !== here && hasGuideDir(named) ? named : undefined;
  const untracked = named && named !== here && !routeTo ? named : undefined;
  const tagsRefused = await newTaskTagRefused(
    db,
    carried,
    tags,
    '{"help":"extract"} = per-AC fields.',
  );
  if (tagsRefused !== undefined) return tagsRefused;

  if (state.confirm !== true) {
    console.log(stepLine(carried));
    console.log('');
    console.log(`Step: confirm — review draft task for AC ${state.ac}: "${acs[state.ac - 1]}":`);
    console.log(`  title/ask:   ${state.ask}`);
    console.log(`  verify:      ${state.verify}`);
    console.log(`  summary:     ${state.summary}`);
    console.log(`  type:        ${type}${state.type === undefined ? ' (default)' : ''}`);
    console.log(`  tags:        ${tags.length > 0 ? tags.join(', ') : '(none)'}`);
    console.log(`  constraints: ${state.constraints ?? '(none)'}`);
    console.log(`  links to:    msg:${msgSid}`);
    if (routeTo)
      console.log(`  folder:      ${routeTo} — task and this criterion go to its tracker`);
    if (untracked) console.log(`  folder:      ${untracked} — no tracker there, task stays here`);
    console.log('');
    console.log('');
    console.log(
      'Add "confirm":true to create it — or change any field first. Nothing is written yet.',
    );
    console.log(resendLine({ ...carried, confirm: true }));
    return 0;
  }

  const beforeTags = new Set((await tagFrequencies(db)).keys());
  const created = await insertTask(db, {
    ...(findingOf ? { parent: findingOf.id, finding: true } : {}),
    title: state.ask!,
    summary: state.summary!,
    original: message.text,
    verify: state.verify,
    // The AC this task exists to satisfy — persisted, because the triage board it came from is
    // gone by the time a fresh subagent picks the task up, and `verify` is a different promise.
    acs: [acs[state.ac - 1]],
    state: TYPE_TO_STATE[type],
    tags,
    files: normalizeFiles(stepProjectRoot(), state.files ?? []),
    ...(state.constraints || untracked
      ? {
          dx_notes: [
            state.constraints && noteBlock({ text: `Constraints: ${state.constraints}` }),
            untracked &&
              noteBlock({
                text: `Touches folder ${untracked}, which has no tracker — filed here.`,
              }),
          ]
            .filter(Boolean)
            .join('\n'),
        }
      : {}),
  });
  await describeTags(db, state.tagDescriptions ?? {});
  // markProcessed: false — same as the link path: only the "done" verdict processes the message.
  await appendMessageToTask(db, created.id, message.id, { markProcessed: false });
  reportEffect(`extract — AC ${state.ac} created task ${shortId(created.id)}`);
  if (routeTo) {
    const target = await folderStore(routeTo);
    let copy: string;
    try {
      copy = await transferCriterion(db, target, message.id, state.ac, created.id, routeTo);
    } finally {
      await closeFolderStore(target);
    }
    reportEffect(`extract — AC ${state.ac} transferred to ${routeTo}`);
    await renderTriagePage(
      db,
      message,
      { ...state, resolved: [...resolved, state.ac] },
      clampVerdict(
        `✓ AC ${state.ac} resolved — transferred to ${routeTo}: task ${shortId(created.id)} filed there under ${copy}.`,
      ),
    );
    return 0;
  }
  const propMatches = await offerTagPropagation(db, tags, beforeTags);
  if (propMatches.length > 0) {
    console.log(
      clampVerdict(
        `✓ AC ${state.ac} resolved — created ${shortId(created.id)} "${orderText(created)}".`,
      ),
    );
    console.log('');
    showRetagPage(propMatches);
    return 0;
  }
  const nextState = { ...state, resolved: [...resolved, state.ac] };
  await renderTriagePage(
    db,
    message,
    nextState,
    clampVerdict(
      `✓ AC ${state.ac} resolved — created ${shortId(created.id)} "${orderText(created)}".`,
    ),
  );
  return 0;
}

// ─── chain traversal (read-only) ─────────────────────────────────────────────

/** `chain` — context view: walk `prev` links back from the CURRENT message (default depth 3),
 * each fenced + its linked tasks. Earlier messages are past — processed by definition — so the
 * chain is read-only context; the action always targets the current message. */
async function runChain(db: Surreal, state: StepState): Promise<number> {
  let start: MessageRecord | null;
  if (state.message) {
    start = await findMessageByShortId(db, state.message);
    if (!start)
      return promptError(
        { page: 'chain' },
        `message "${state.message}" not found.`,
        'Send step \'{}\' to see current chain head. Use {"page":"capture"} to create new message.',
        '{"help":"chain"} = context view.',
      );
  } else {
    start = (await listUnprocessedMessages(db))[0] ?? null;
    if (!start)
      return promptError(
        { page: 'chain' },
        'no unprocessed message — nothing is being triaged.',
        "Start: step '{}' to see what work is available.",
        '{"help":"chain"} = context view.',
      );
  }
  const depth = Number.isInteger(state.depth) && state.depth! >= 0 ? state.depth! : 3;
  console.log(stepLine({ page: 'chain', message: shortId(start.id), depth }));
  console.log('');
  console.log(`Chain from msg:${shortId(start.id)}, newest first (${depth} back). Context ONLY —`);
  console.log('triage action still targets current message. Need further back? Raise "depth".');
  // The walk is done FIRST so the state map covers exactly the rows this page prints: the chain
  // is at most `depth + 1` messages and their linked tasks, never the whole table.
  const walked: { message: MessageRecord; linked: TaskRecord[] }[] = [];
  for (let i = 0, m: MessageRecord | null = start; i <= depth && m; i++) {
    walked.push({ message: m, linked: await getTasksLinkingMessage(db, m.id) });
    m = m.prev ? await findMessageByShortId(db, shortId(m.prev)) : null;
  }
  const chainStates = await effectiveStatesFor(
    db,
    walked.flatMap(w => w.linked),
  );
  for (const [i, { message: current, linked }] of walked.entries()) {
    const status = current.processed_at
      ? current.addressed_at
        ? 'addressed'
        : 'processed'
      : 'UNPROCESSED';
    console.log('');
    console.log(`${i === 0 ? '● current' : `↑ prev ${i}`} [${status}]`);
    console.log(fencedMessage(current));
    // What it REPEATS, when it repeats something: without this line a message dispositioned by
    // capture-time dedupe or by `covered_by` reads as processed-with-no-task, which is
    // indistinguishable from a zero-work verdict.
    if (current.duplicate_of) {
      console.log(`  repeats: msg:${shortId(current.duplicate_of)}`);
    }
    console.log(
      linked.length === 0
        ? '  linked tasks: (none)'
        : `  linked tasks:\n${linked.map(t => `  ${taskRowFrom(t, chainStates)}`).join('\n')}`,
    );
    // A message closed with no task still has an outcome — a zero-work verdict, often a rule filed
    // to the topic index. Without this line it read as "processed, nothing happened".
    if (linked.length === 0 && current.verdict_reason) {
      console.log(
        `  outcome: no task — ${current.verdict_reason} (verdict by ${current.verdict_by ?? 'unstated'})`,
      );
    }
  }
  return 0;
}

// ─── retriage (mistake correction) ───────────────────────────────────────────

/** `retriage` — send processed message(s) back to the unprocessed pool (clears BOTH lifecycle
 * timestamps; links stay). The correction path for premature/blind verdicts. */
async function runRetriage(db: Surreal, state: StepState): Promise<number> {
  // Singular `message` is an alias for a one-element `messages`: every ADJACENT page that takes a
  // message (`triage`, `chain`, `fulfillment`, `retag`) spells it singular, so a one-message
  // retriage — the common case, and the correction path for exactly the verdict those pages just
  // rendered — was a refusal that cost a round trip purely on a field name (note dx3891ec).
  const ids = normalizeList(state.messages ?? state.message);
  if (ids.length === 0) {
    console.log(stepLine({ page: 'retriage' }));
    console.log('');
    console.log(
      'Step: retriage — add "messages": ["<msg-short-id>", ...] to send them back to the',
    );
    console.log('unprocessed pool for fresh verdict (links are kept). Then "confirm": true.');
    return 0;
  }
  const targets: MessageRecord[] = [];
  for (const id of ids) {
    const m = await findMessageByShortId(db, id.replace(/^msg:/, '').replace(/^message:/, ''));
    if (!m) {
      return promptError(
        { page: 'retriage', messages: ids },
        `message "${id}" not found — nothing retriaged (all-or-nothing).`,
        'Check message short id. Use {"page":"chain"} to browse messages.',
        '{"help":"retriage"} = correction path.',
      );
    }
    targets.push(m);
  }
  if (state.confirm !== true) {
    console.log(stepLine({ page: 'retriage', messages: ids }));
    console.log('');
    console.log(`Step: retriage — ${targets.length} message(s) will re-enter unprocessed pool:`);
    for (const m of targets) console.log(`  msg:${shortId(m.id)}  ${m.text}`);
    console.log('Add "confirm":true and re-send to proceed. Nothing is written yet.');
    console.log(resendLine({ page: 'retriage', messages: ids, confirm: true }));
    return 0;
  }
  for (const m of targets) await markMessageUnprocessed(db, m.id);
  console.log(
    `✓ ${targets.length} message(s) back in unprocessed pool — triage them one at a time: step '{}'.`,
  );
  return 0;
}

// ─── parked findings (Claude messages) ─────────────────────────────────────

/** The user's standing capture policy, as the lines a finding's parker and its triage read. */
function findingPolicyLines(policy: string): string[] {
  if (policy === '') return [];
  return [
    "USER'S capture policy for findings — what to keep and what to discard:",
    ...policy.split('\n').map(line => `  ${line}`),
  ];
}

/**
 * `park` — a worker files something it found that is NOT its task's work (a bug, a failing test,
 * uncommitted leftovers, an improvement) as a Claude message, instead of fixing it in the wrong
 * task or losing it. It waits for the user's approval before triage sees it, unless the user
 * turned autoaccept on (`findings` page).
 */
async function runPark(db: Surreal, state: StepState): Promise<number> {
  const settings = await readFindingSettings(db);
  const kind = state.kind ?? 'other';
  if (!(FINDING_KINDS as readonly string[]).includes(kind)) {
    return promptError(
      { page: 'park', kind },
      `unknown "kind": "${kind}".`,
      `Use one of: ${FINDING_KINDS.join(', ')}.`,
      '{"help":"park"} = park finding for triage.',
    );
  }
  if (!state.text || state.text.trim() === '') {
    console.log(stepLine({ page: 'park' }));
    console.log('');
    console.log(
      "Step: park — file something you found that is NOT your task's work, so it becomes task " +
        'of its own instead of scope creep or lost note. Add "text" (what you found, where, and ' +
        `how to see it) and "kind" (${FINDING_KINDS.join(' | ')}), plus "task": "<your task id>".`,
    );
    for (const line of findingPolicyLines(settings.policy)) console.log(line);
    console.log(
      settings.autoaccept
        ? 'Autoaccept is ON: it goes straight to triage.'
        : 'Autoaccept is OFF: it waits for user to approve it before triage sees it.',
    );
    return 0;
  }
  let taskContext: RecordId<'task'> | undefined;
  if (state.task !== undefined) {
    const { task, error } = await resolveTask(db, state.task);
    if (!task)
      return promptError(
        { page: 'park', task: state.task },
        error ?? 'task not found.',
        'Name task you are working on, or omit "task".',
        '{"help":"park"} = park finding for triage.',
      );
    taskContext = task.id;
  }
  const message = await parkFinding(db, state.text.trim(), kind as FindingKind, taskContext);
  const sid = shortId(message.id);
  console.log(
    message.approved_at === undefined
      ? `✓ parked msg:${sid} (${kind}) — waiting for user to approve it for triage. Carry on with your own task.`
      : `✓ parked msg:${sid} (${kind}) — autoaccept is on, so it is queued for triage. Carry on with your own task.`,
  );
  for (const line of findingPolicyLines(settings.policy)) console.log(line);
  return 0;
}

/**
 * `findings` — the USER's side of parked findings: list the ones waiting and on hold, approve them
 * into triage, take an approval back before triage has it, hold or release them, dismiss them, and
 * set autoaccept and the capture policy. Every write needs `"fromUser": true` — an agent approving
 * its own finding would defeat the gate.
 */
async function runFindings(db: Surreal, state: StepState): Promise<number> {
  const approve = normalizeList(state.approve);
  const dismiss = normalizeList(state.dismiss);
  const disapprove = normalizeList(state.disapprove);
  const hold = normalizeList(state.hold);
  const unhold = normalizeList(state.unhold);
  const writes =
    approve.length > 0 ||
    dismiss.length > 0 ||
    disapprove.length > 0 ||
    hold.length > 0 ||
    unhold.length > 0 ||
    state.edit !== undefined ||
    state.autoaccept !== undefined ||
    state.policy !== undefined;
  if (writes && state.fromUser !== true) {
    return promptError(
      { page: 'findings' },
      "approving, dismissing, holding, editing and findings settings are USER's decisions.",
      'Agent files finding with {"page":"park"} and leaves rest to user.',
      '{"help":"findings"} = user\'s side of parked findings.',
    );
  }
  const resolve = async (ids: string[]) => {
    const found: MessageRecord[] = [];
    for (const id of ids) {
      const m = await findMessageByShortId(db, parseMessageRef(id) ?? id);
      if (!m || m.author !== 'agent') return { missing: id, found };
      found.push(m);
    }
    return { missing: undefined, found };
  };
  const toApprove = await resolve(approve);
  const toDismiss = await resolve(dismiss);
  const toDisapprove = await resolve(disapprove);
  const toHold = await resolve(hold);
  const toUnhold = await resolve(unhold);
  const missing =
    toApprove.missing ??
    toDismiss.missing ??
    toDisapprove.missing ??
    toHold.missing ??
    toUnhold.missing;
  if (missing !== undefined) {
    return promptError(
      { page: 'findings' },
      `"${missing}" is not parked finding — nothing written (all-or-nothing).`,
      'List waiting ones: {"page":"findings"}.',
      '{"help":"findings"} = user\'s side of parked findings.',
    );
  }
  // Edit first: "reword it, then approve it" is one request, and triage must read the new words.
  if (state.edit !== undefined) {
    const code = await runFindingEdit(db, state, state.edit);
    if (code !== 0) return code;
  }
  if (state.autoaccept !== undefined)
    await writeSetting(db, SettingKey.findingAutoaccept, String(state.autoaccept));
  if (state.policy !== undefined)
    await writeSetting(db, SettingKey.findingPolicy, state.policy.trim());
  for (const m of toApprove.found) {
    const done = await approveFinding(db, m.id);
    console.log(
      done
        ? `✓ approved msg:${shortId(m.id)} — queued for triage.`
        : `· msg:${shortId(m.id)} was not undecided (already approved or dismissed) — unchanged.`,
    );
  }
  for (const m of toDismiss.found) {
    const done = await dismissFinding(db, m.id, state.reason?.trim());
    console.log(
      done
        ? `✓ dismissed msg:${shortId(m.id)} — out of queue, kept for record.`
        : `· msg:${shortId(m.id)} was not undecided (already approved or dismissed) — unchanged.`,
    );
  }
  for (const m of toDisapprove.found) {
    const done = await disapproveFinding(db, m.id);
    console.log(
      done
        ? `✓ disapproved msg:${shortId(m.id)} — out of triage queue, waiting for your decision again.`
        : `· msg:${shortId(m.id)} was not approved, or triage already has it — unchanged.`,
    );
  }
  for (const m of toHold.found) {
    const done = await holdFinding(db, m.id);
    console.log(
      done
        ? `✓ held msg:${shortId(m.id)} — on hold: not queued for triage, not dismissed.`
        : `· msg:${shortId(m.id)} was not waiting (on hold already, approved or dismissed) — unchanged.`,
    );
  }
  for (const m of toUnhold.found) {
    const done = await unholdFinding(db, m.id);
    console.log(
      done
        ? `✓ released msg:${shortId(m.id)} from hold — waiting for your decision again.`
        : `· msg:${shortId(m.id)} was not on hold — unchanged.`,
    );
  }
  const settings = await readFindingSettings(db);
  const parked = await listParkedFindings(db);
  const held = await listHeldFindings(db);
  const line = (m: MessageRecord) => {
    const from = m.task_context ? ` (found during ${shortId(m.task_context)})` : '';
    const note = m.finding_note ? `\n    your context: ${m.finding_note}` : '';
    return `  msg:${shortId(m.id)}  [${m.finding_kind ?? 'other'}]${from}  ${m.text}${note}`;
  };
  console.log(stepLine({ page: 'findings' }));
  console.log('');
  console.log(
    `Autoaccept: ${settings.autoaccept ? 'ON — parked findings go straight to triage' : 'OFF — each finding waits for approval'}.`,
  );
  console.log(
    settings.policy === ''
      ? 'Capture policy: none set.'
      : `Capture policy:\n  ${settings.policy.split('\n').join('\n  ')}`,
  );
  console.log('');
  if (parked.length === 0) console.log('No findings waiting for approval.');
  else {
    console.log(`${parked.length} finding(s) waiting for approval, oldest first:`);
    for (const m of parked) console.log(line(m));
  }
  if (held.length > 0) {
    console.log(`${held.length} finding(s) on hold, oldest first:`);
    for (const m of held) console.log(line(m));
  }
  if (parked.length + held.length > 0) {
    console.log('');
    console.log(
      'Approve: {"page":"findings","approve":["<id>"],"fromUser":true} · Dismiss: {"page":"findings","dismiss":["<id>"],"reason":"...","fromUser":true} · Hold: {"page":"findings","hold":["<id>"],"fromUser":true} · Release: {"page":"findings","unhold":["<id>"],"fromUser":true} · Edit: {"page":"findings","edit":"<id>","text":"...","note":"...","fromUser":true}',
    );
  }
  return 0;
}

/** The `findings` page's `edit`: rewrite an undecided finding's `text` and/or set the user's
 *  context on it (`note`). Returns the page's exit code — non-zero means nothing was written. */
async function runFindingEdit(db: Surreal, state: StepState, ref: string): Promise<number> {
  const help = '{"help":"findings"} = user\'s side of parked findings.';
  const m = await findMessageByShortId(db, parseMessageRef(ref) ?? ref);
  if (!m || m.author !== 'agent') {
    return promptError(
      { page: 'findings' },
      `"${ref}" is not parked finding — nothing written.`,
      'List waiting ones: {"page":"findings"}.',
      help,
    );
  }
  const sid = shortId(m.id);
  const text = state.text?.trim();
  if (text === undefined && state.note === undefined) {
    return promptError(
      { page: 'findings', edit: sid },
      'nothing to change — send new words in "text", your context in "note", or both.',
      'Empty "note" clears context.',
      help,
    );
  }
  if (text === '') {
    return promptError(
      { page: 'findings', edit: sid },
      '"text" is empty — finding cannot be edited to nothing. Nothing written.',
      'Send new words in "text", or leave "text" out to change only context.',
      help,
    );
  }
  const change = { text, note: state.note?.trim() };
  if (await editFinding(db, m.id, change)) {
    console.log(`✓ edited msg:${sid}.`);
    return 0;
  }
  // Approved but not triaged yet: the approval is taken back, the edit lands, and the finding is
  // approved again — off any triage run reading it — so the user's one edit is enough.
  const reapproved =
    m.approved_at !== undefined &&
    m.processed_at === undefined &&
    (await takeOverMessage(db, m.id)) &&
    (await disapproveFinding(db, m.id)) &&
    (await editFinding(db, m.id, change)) &&
    (await approveFinding(db, m.id));
  if (m.approved_at !== undefined && m.processed_at === undefined) await releaseMessage(db, m.id);
  if (!reapproved) {
    return promptError(
      { page: 'findings', edit: sid },
      `msg:${sid} is already triaged or dismissed — nothing written.`,
      'Change task triage made from it instead.',
      help,
    );
  }
  console.log(`✓ edited msg:${sid} — still approved, queued for triage with new words.`);
  return 0;
}

/**
 * THE USER'S HANDS ON THE UNTRIAGED MESSAGES — the Tasks view's edit / take over / send back /
 * delete. `fromUser`-gated like `findings`: an agent rewriting, unholding or deleting the user's
 * words would defeat both the words and the hold. Delete is confirm-gated like `delete-context`.
 */
async function runInbox(db: Surreal, state: StepState): Promise<number> {
  const writes =
    state.edit !== undefined ||
    state.takeover !== undefined ||
    state.release !== undefined ||
    state.delete !== undefined;
  if (writes && state.fromUser !== true) {
    return promptError(
      { page: 'inbox' },
      "editing, taking over, releasing and deleting message are USER's moves.",
      'Agent reads messages through triage, never rewrites them.',
      '{"help":"inbox"} = user\'s side of untriaged messages.',
    );
  }
  const resolve = async (ref: string) => {
    const m = await findMessageByShortId(db, parseMessageRef(ref) ?? ref);
    return m && m.author !== 'claude' ? m : null;
  };
  const notFound = (ref: string) =>
    promptError(
      { page: 'inbox' },
      `"${ref}" is not untriaged message — nothing written.`,
      'List them: {"page":"inbox"}.',
      '{"help":"inbox"} = user\'s side of untriaged messages.',
    );
  // Edit, then take over, then release: "save and send back" is ONE request, in that order.
  if (state.edit !== undefined) {
    const m = await resolve(state.edit);
    if (!m) return notFound(state.edit);
    const sid = shortId(m.id);
    const text = state.text?.trim() ?? '';
    if (text === '') {
      return promptError(
        { page: 'inbox', edit: sid },
        '"text" is empty — message cannot be edited to nothing. Nothing written.',
        'Send new words in "text".',
        '{"help":"inbox"} = user\'s side of untriaged messages.',
      );
    }
    // A triage run holding it is taken off it here, not by a second request from the user: the
    // hold only guards the write, so it is lifted again unless this request takes the message over.
    let took = false;
    if (!(await editMessageText(db, m.id, text))) {
      took = await takeOverMessage(db, m.id);
      if (!took || !(await editMessageText(db, m.id, text))) {
        return promptError(
          { page: 'inbox', edit: sid },
          `msg:${sid} is already triaged — nothing written.`,
          'Change task triage made from it instead.',
          '{"help":"inbox"} = user\'s side of untriaged messages.',
        );
      }
      if (state.takeover === undefined && state.release === undefined)
        await releaseMessage(db, m.id);
    }
    console.log(
      took
        ? `✓ edited msg:${sid} — took it from triage run that held it; queued again with new words.`
        : `✓ edited msg:${sid}.`,
    );
  }
  if (state.takeover !== undefined) {
    const m = await resolve(state.takeover);
    if (!m) return notFound(state.takeover);
    const sid = shortId(m.id);
    console.log(
      (await takeOverMessage(db, m.id))
        ? `✓ took msg:${sid} over from triage — held out of queue until it is released.`
        : `· msg:${sid} is already triaged — unchanged.`,
    );
  }
  if (state.release !== undefined) {
    const m = await resolve(state.release);
    if (!m) return notFound(state.release);
    const sid = shortId(m.id);
    console.log(
      (await releaseMessage(db, m.id))
        ? `✓ released msg:${sid} — back in triage queue.`
        : `· msg:${sid} was not taken over — unchanged.`,
    );
  }
  if (state.delete !== undefined) {
    const m = await resolve(state.delete);
    if (!m || m.processed_at !== undefined) return notFound(state.delete);
    const sid = shortId(m.id);
    const linking = await getTasksLinkingMessage(db, m.id);
    if (state.confirm !== true) {
      console.log(stepLine({ page: 'inbox', delete: sid, fromUser: true }));
      console.log('');
      console.log(`Step: delete — msg:${sid} will be removed from triage queue for good.`);
      console.log(`  "${clampNotice(m.text)}"`);
      console.log(
        linking.length === 0
          ? '  Linked from no task.'
          : `  Linked from ${linking.length} task(s) — link is stripped from each: ${linking
              .map(t => shortId(t.id))
              .join(', ')}`,
      );
      console.log('Add "confirm":true and re-send to delete. Nothing is removed yet.');
      console.log(resendLine({ page: 'inbox', delete: sid, confirm: true, fromUser: true }));
      return 0;
    }
    // Held by a triage run: taken off it here, so the user's one delete is enough.
    if (
      !(await deleteMessage(db, m.id)) &&
      !((await takeOverMessage(db, m.id)) && (await deleteMessage(db, m.id)))
    ) {
      return promptError(
        { page: 'inbox', delete: sid },
        `msg:${sid} is already triaged — nothing removed.`,
        'Change or discard task triage made from it instead.',
        '{"help":"inbox"} = user\'s side of untriaged messages.',
      );
    }
    console.log(
      `✓ deleted msg:${sid}` +
        (linking.length === 0 ? '.' : ` (unlinked from ${linking.length} task(s)).`),
    );
  }
  const [rows] = await db.query<[InboxMessageRow[]]>(INBOX_QUERY);
  console.log(stepLine({ page: 'inbox' }));
  console.log('');
  if ((rows ?? []).length === 0) console.log('No untriaged messages.');
  else {
    console.log(`${rows.length} untriaged message(s), oldest first:`);
    for (const r of rows) {
      const who = r.author === 'agent' ? 'claude' : 'user';
      console.log(`  msg:${shortId(r.id)}  [${who} · ${inboxState(r)}]  ${r.text}`);
    }
  }
  return 0;
}

// ─── fulfillment flow (task done → message verified) ────────────────────────

/** Unaddressed messages ready for a fulfillment verdict: no pending (open/in-progress/blocked)
 * linked tasks remain. Two shapes both qualify — (a) linked tasks that are ALL done, and (b) a
 * message whose linked tasks were since archived/deleted, leaving zero LIVE links. Case (b) used
 * to be excluded, which stranded such messages as permanently unaddressed (2026-07-08 bug: MSG
 * "vp check --fix" sat processed-but-unaddressed forever with no live tasks). Both now surface so
 * the agent gives an explicit verdict — fulfilled, or spawn fresh work.
 *
 * The selection itself is `db/messages.ts`'s `listFulfillmentReadyMessages`, shared with `watch`:
 * the router and the lane check must agree about what the triage lane owns, or the check reports
 * an empty queue for work the router would have served (task 71cd20ht71ytonzc71cp). */
const fulfillmentReady = async (db: Surreal): Promise<MessageRecord[]> => {
  await addressFulfilledMessages(db);
  return [];
};

/**
 * What THIS message must be judged against: the AC board triage recorded on it. A message triaged
 * before boards existed (or one whose board was never stated) has no acs — its whole text is then
 * the single criterion, the same fallback `complete` makes to a task's done-when. Never zero
 * criteria: a verdict with nothing to answer for is the bulk boolean again.
 */
function messageCriteria(m: MessageRecord): string[] {
  const acs = (m.acs ?? []).filter(a => a.trim() !== '');
  return acs.length > 0 ? acs : [m.text.trim()];
}

/**
 * What a TASK is judged against — the task twin of `messageCriteria`, and the ONE definition of
 * the list `complete` indexes with `acChecks`. Explicit ACs when it has them; otherwise its
 * done-when IS its single criterion (that branch is not a bypass — see `runComplete`), and a task
 * with neither is asked what proves it finished. Never zero criteria.
 *
 * Shared with `show` so the COUNT is readable BEFORE an `acChecks` payload is composed: it used to
 * be invisible until the gate refused, which cost a full re-send of a ~2KB evidence payload
 * (dx794713). A board computed separately from the gate would be worse than none — it would send a
 * worker to `complete` confident in a wrong number — so both render from here.
 */
function taskCriteria(task: TaskRecord): string[] {
  const acs = task.acs ?? [];
  if (acs.length > 0) return acs;
  // One criterion per separately checkable clause of the done-when — see `splitDoneWhen`.
  const clauses = splitDoneWhen(task.verify ?? '');
  return clauses.length > 0
    ? clauses.map(c => `done-when: ${c}`)
    : ['done-when: (none recorded — state what proves this task is finished)'];
}

/**
 * The `Criteria verified (N)` stamp `complete` writes into a task's dx_notes — the actual
 * checked/result lines behind that task being done. The LAST one: notes accumulate (re-completion
 * appends another stamp) and the newest is the one that closed the task. Undefined for tasks
 * completed before the per-AC gate existed — their notes carry only an evidence line.
 */
function criteriaVerifiedBlock(t: TaskRecord): string | undefined {
  const notes = t.dx_notes ?? '';
  // A task still awaiting its validator carries only the worker's proofs; its block says so.
  const at = Math.max(
    notes.lastIndexOf('Criteria verified ('),
    notes.lastIndexOf('Criteria proofs ('),
  );
  return at === -1 ? undefined : notes.slice(at).trimEnd();
}

/**
 * What a surface prints under a task with NO `Criteria verified (` stamp. It used to be a flat
 * negative, and that negative is a claim this code cannot make: `criteriaVerifiedBlock` reads ONE
 * literal, so a verification written as a plain `enrich` note is invisible to it. Measured cost
 * (x4cg09sxotgnpabi3aee): on msg:yhjwyk33nol75e4dwumm the carrier p8vmyk66accyjs92d2zt held a full
 * 4-AC live-browser verification in note [dxfc74ec], the board said "nothing recorded", and the
 * orchestrator read that literally and briefed a duplicate task plus a redundant browser sweep off
 * the false gap.
 *
 * HANDLES, not note content. [dxfc74ec] alone is a multi-paragraph block, and this text prints
 * inside the footer that exists precisely because this region already blew up to three ~1.5KB
 * copies once (msg:2x6lyqi0kkc5u1p5d5rq, task 4owvz9nq8k0adrjdiofk). Handles are DERIVED from note
 * text by `noteHandle`, never stored, so every note in the existing corpus has one and the list
 * cannot come back empty on a task that plainly has notes. Truly empty notes keep the old line
 * verbatim: that is the one case where the negative is TRUE.
 */
function verificationRecordOrPointer(t: TaskRecord): string {
  const block = criteriaVerifiedBlock(t);
  if (block) return block;
  if (!hasVerificationRecord(t))
    return '(nothing recorded — completed before per-AC verification; check it yourself)';
  const handles = noteBlocks(t.dx_notes).map(b => `[${parseNote(b).id}]`);
  return (
    `(no per-AC stamp — completed before that gate existed — but ${handles.length} note(s) ARE recorded: ${handles.join(' ')}\n` +
    `read them before treating this as unverified: {"page":"show","task":"${shortId(t.id)}"})`
  );
}

/**
 * HOW MUCH is recorded on this task — 2 = a per-AC `Criteria verified` stamp, 1 = notes to read
 * but no stamp, 0 = nothing at all. The predicate half of `verificationRecordOrPointer`, factored
 * out and used by its own branches so the two cannot drift: the board needs to ASK how strong a
 * task's record is without rendering it.
 *
 * Three levels rather than a boolean, measured (waekweko9u8xelu0im9j). "Anything at all" was the
 * obvious threshold and it is the wrong one: read against the live tracker (219 messages with a
 * board and linked tasks, 396 ACs with a carrier), a >0 threshold flagged 0 ACs — including the
 * incident this was filed for, where the arrowed carrier p8vmyk66accyjs92d2zt has notes and no
 * stamp, so a boolean makes the fix a no-op on its own case. The stamp threshold flagged 17 ACs
 * across 6 of those 219 messages, and both known bad boards (uznqomsmauqyryo20b7x,
 * yhjwyk33nol75e4dwumm) are among the 6 — it separates exactly the population meant.
 */
function verificationRank(t: TaskRecord): 0 | 1 | 2 {
  if (criteriaVerifiedBlock(t) !== undefined) return 2;
  return noteBlocks(t.dx_notes).length > 0 ? 1 : 0;
}

/** Is there ANYTHING recorded to read — the line `verificationRecordOrPointer`'s flat negative is
 * true on, and the one case where the board can honestly say nothing was recorded. */
function hasVerificationRecord(t: TaskRecord): boolean {
  return verificationRank(t) > 0;
}

/**
 * The whole LAST completion stamp `complete` wrote — evidence line, check line and criteria block
 * — indented for quoting back. This is what the already-done guard shows a caller who re-sent a
 * complete in order to read a receipt that scrolled: the answer to "did my completion land?" is
 * the stamp, so showing it is what makes the refusal informative instead of merely safe.
 */
function lastVerificationStamp(t: TaskRecord): string | undefined {
  const notes = t.dx_notes ?? '';
  const at = notes.lastIndexOf('Verified: ');
  const block = at === -1 ? criteriaVerifiedBlock(t) : notes.slice(at).trimEnd();
  return block
    ?.split('\n')
    .map(l => `  ${l}`)
    .join('\n');
}

/**
 * The worker's completion receipt, printed on the read-only pages a validator opens (`start`,
 * `show`, `work`) for a task in `validating`. The validate brief tells it to re-run each criterion's
 * `checked` and compare with its `result`, and those lines live only in the dx_notes stamp — which
 * `noteLines` filters out as a receipt, so every read page used to print "Notes: none yet" here and
 * a validator went grepping the source for it (msg:wbm0sjina9ohiv7occjd). Validating only: on an
 * open or in-progress task the last stamp belongs to a completion that was since reopened.
 */
async function completionReceiptLines(db: Surreal, t: TaskRecord): Promise<string[]> {
  if (t.state !== 'validating') return [];
  const stamp = lastVerificationStamp(t);
  return [
    "Worker's completion receipt — re-run each `checked`, compare what comes back with its `result`:",
    stamp ?? '  (no completion stamp recorded — it reached validating without {"page":"complete"})',
    // Task ywtozpgy, 2026-10-21: 14 validator completes refused in 12 of 18 runs, a worker's
    // "read X:10-20" copied into the verdict. The rule sits where the copied lines are read.
    'YOUR verdict: each acChecks "checked" = one command copied verbatim from YOUR "check" (chain all with `&&`), else refused. Worker\'s "read X:10-20" = `grep -q \'<line>\' X` or `sed -n 10,20p X` in "check".',
    ...(await takenFromSubtaskLines(db, t)),
    ...judgementOnlyLines(t, subtasksDoneAcs(taskCriteria(t), await getChildren(db, t.id))),
    ...userConfirmLines(t),
    ...validatorRecordLines(t),
  ];
}

/** What an earlier validator run already recorded (`validated_acs`): a restarted validator goes on
 * from there. Each still needs its command in the verdict's "check". */
function validatorRecordLines(t: TaskRecord): string[] {
  if (!t.validated_acs?.length) return [];
  return [
    'Validator records so far (yours or an earlier validator run) — kept, count in your completion; still put each command in "check". Void one: {"page":"ac","task":"' +
      shortId(t.id) +
      '","acChecks":[{"ac":N,"unverify":true}]}',
    renderAcVerificationBoard(
      taskCriteria(t),
      new Map(t.validated_acs.map(c => [c.ac, c])),
      new Map(),
    ),
  ];
}

/** Criteria the worker could only judge, not yet confirmed by the user. Audit 2026-10-25: 15
 * validator completes were refused for these and re-sent; the way through is named before the
 * first send. */
function judgementOnlyLines(t: TaskRecord, trackerSeen: Map<number, string>): string[] {
  const confirmed = new Set(
    (t.questions ?? [])
      .filter(q => q.answer && !q.answer_retracted_to)
      .flatMap(q => q.confirm_acs ?? []),
  );
  const judged = (t.ac_checks ?? [])
    .filter(c => c.judgement && !c.subtask && !confirmed.has(c.ac))
    .map(c => c.ac);
  const seen = judged.filter(n => trackerSeen.has(n));
  const ns = judged.filter(n => !trackerSeen.has(n));
  const seenLines = seen.map(
    n => `AC ${n}: ${trackerSeen.get(n)} — proven, no question, no command needed.`,
  );
  if (ns.length === 0) return seenLines;
  return [
    ...seenLines,
    `Worker proved AC ${ns.join(', ')} by judgement only. Command can prove it? put it in "check". No command can exist (look on screen, wording, audit)? You check it YOURSELF — re-read, re-measure, look; worker record may be wrong or stale: met → that acChecks entry carries "judged":"<why it holds>"; not met or not shown done → reject. ` +
      `Ask user ONLY when requirement itself is unclear: {"page":"question","task":"${shortId(t.id)}","confirmAcs":[${ns.join(',')}],"unclear":"<what in the requirement is unclear>","ask":"<the reading you need settled>","verify":"user says which reading holds","summary":"<~10 words>"}`,
  ];
}

/** Criteria worded as a quality with nothing that would show it (task 3s1sfe52nl5n77chfino):
 * refused at authoring, so no worker inherits a criterion only judgement could close. */
function unprovableAcRefusal(echo: Record<string, unknown>, acs: string[]): number | undefined {
  const bad = unprovableAcs(acs);
  if (bad.length === 0) return undefined;
  return promptError(
    echo,
    `AC ${bad.map(n => `${n} "${acs[n - 1]}"`).join(', ')} names no proof — nothing says how it would be seen met.`,
    'Rephrase each to name its proof kind: a run (test, build, command and its output), a read that fails when false (fact on disk the work did not write), or the user confirming a look or wording. Nothing written; re-send.',
    '{"help":"criteria"} = acceptance criteria as spec, each naming its proof.',
  );
}

/** The user's answers to a validator's confirm questions: the validator reads them before ruling. */
function userConfirmLines(t: TaskRecord): string[] {
  const asked = (t.questions ?? []).filter(
    q => q.confirm_acs?.length && q.answer && !q.answer_retracted_to,
  );
  if (asked.length === 0) return [];
  return [
    "User answered your confirm question — confirms? complete, that criterion's entry may rest on judgement; says wrong? reject:",
    ...asked.map(q => `  AC ${q.confirm_acs!.join(', ')} (question ${q.id}): ${q.answer}`),
  ];
}

/**
 * The criteria the builder took from subtasks, as the validator must read them (msg axaw7buj): one
 * a subtask's OWN validator passed is trusted and needs no entry; one whose subtask skipped or
 * never had a validator is the validator's to check like any other.
 */
async function takenFromSubtaskLines(db: Surreal, t: TaskRecord): Promise<string[]> {
  const taken = (t.ac_checks ?? []).filter(c => c.subtask);
  if (taken.length === 0) return [];
  const bySid = new Map((await getChildren(db, t.id)).map(c => [shortId(c.id), c]));
  const criteria = taskCriteria(t);
  return [
    'Criteria taken from subtasks — validated subtask = trusted, no re-check, no acChecks entry; NOT validated = check it yourself:',
    ...taken.map(c => {
      const child = bySid.get(c.subtask!);
      const head = `  AC ${c.ac} "${criteria[c.ac - 1] ?? ''}" ← subtask ${c.subtask}`;
      return child && validatedChild(child)
        ? `${head} (validated): ${childVerdict(child)}`
        : `${head} — NOT validated on its own: check it yourself, own acChecks entry.`;
    }),
  ];
}

/**
 * A live task the board can OFFER against an uncovered AC even though it has no edge to this
 * message, plus the linked task it hangs under — the relation is printed because linking is a
 * judgement about task identity the CLI never makes for the caller, so a candidate has to arrive
 * with a stated reason to be looked at.
 */
interface AcCandidate {
  task: TaskRecord;
  /** The task WITH the message edge that this one descends from. */
  via: TaskRecord;
}

/**
 * Live descendants of the tasks that DO carry an edge to this message — the candidates the board
 * offers for an AC no linked task records (task 39by4oxrs1fa485h8lub).
 *
 * Why descendants and not a text search of the AC: the measured failure was a task SPLIT OUT of a
 * linked one (zgomcnqhqsl9qontzg6k under a linked parent on msg:7pfcdux86yz90tq9nm3b, four workers
 * stalled) — a split inherits its parent's subtree position and NOT its message edge, so the
 * parent link is the actual evidence, whereas a similarity score is a guess the board would be
 * inviting the caller to link on.
 *
 * `linked` is the result of `getTasksLinkingMessage` for THIS message, so the exclusion is about
 * an edge to this message only: a descendant linked to some OTHER message is still a candidate
 * here, because it is still absent from the board above.
 *
 * Live = not `done`, not `archived` — the same two states `findTasksCoveringAc` (db/tasks.ts:363)
 * excludes, and `effectiveState` passes both straight through, so the printed state agrees.
 */
async function acCandidates(db: Surreal, linked: TaskRecord[]): Promise<AcCandidate[]> {
  const linkedIds = new Set(linked.map(t => t.id.toString()));
  const out: AcCandidate[] = [];
  for (const anchorTask of linked) {
    for (const d of await getDescendants(db, anchorTask.id)) {
      const key = d.id.toString();
      if (linkedIds.has(key)) continue; // already printed above as linked
      if (d.state === 'done' || d.state === 'archived') continue;
      if (out.some(c => c.task.id.toString() === key)) continue;
      out.push({ task: d, via: anchorTask });
    }
  }
  return out;
}

/**
 * Advisory rows for one AC whose carriers hold no per-AC verification stamp, naming the linked
 * DONE tasks that do. Empty in every other case — an AC whose carrier is stamped, or a board
 * where no other linked done task is stamped either, prints not one extra line (`acCandidates`'
 * contract). Measured against the live tracker: 17 ACs on 6 of 219 boards (see
 * `verificationRank`), so this is not a row a healthy board grows.
 *
 * Why LIST and not re-attribute: the arrows are AC-TEXT equality (`coveredAcs`), so the task that
 * actually did the work is invisible to them whenever it holds its own done-when instead of the
 * message's wording — and the board has no evidence it covers this AC, only that it is linked,
 * finished, and verified something. Claiming coverage from that is the similarity guess
 * `acCandidates` refuses to make. Measured (waekweko9u8xelu0im9j): on msg:uznqomsmauqyryo20b7x
 * all three arrows named p8vmyk66accyjs92d2zt, which was never verified against them, while
 * sx3cfj2cjcv0mb89xthi — same Linked (done) list, live 390x844 rects in notes dxae3534/dx69d068,
 * committed as pqqpwsnl c3a8a7e4 — sat unattributed lower down, and a triage worker following the
 * arrows alone reached a FALSE gap verdict one rubber-stamp from refiling committed work.
 */
function unrecordedCarrierAdvisory(
  carriers: TaskRecord[],
  linked: TaskRecord[],
  states: Map<string, EffectiveTaskState>,
): string[] {
  if (carriers.length === 0 || carriers.some(t => verificationRank(t) === 2)) return [];
  const carrierIds = new Set(carriers.map(t => t.id.toString()));
  const elsewhere = linked.filter(
    t =>
      !carrierIds.has(t.id.toString()) &&
      shownState(t, states) === 'done' &&
      verificationRank(t) === 2,
  );
  if (elsewhere.length === 0) return [];
  return [
    '       ! no carrier above holds per-AC verification for this criterion, and these linked',
    '       DONE tasks DO carry one — not attributed to this AC (they do not hold its text), but',
    '       read them before calling this AC gap:',
    ...elsewhere.map(
      t =>
        `       ? ${shortId(t.id)} [${shownState(t, states)}] "${orderText(t)}" — ` +
        `{"page":"show","task":"${shortId(t.id)}"}`,
    ),
  ];
}

/**
 * The fulfillment board: per AC of the message, which linked task carries it and WHAT THAT TASK
 * WAS ACTUALLY VERIFIED AGAINST, quoted from its own completion stamp. Rendering the checks is
 * the point — the verdict is then read off recorded evidence instead of recalled, which is the
 * one thing that makes a per-AC answer cheaper than a blanket "yes".
 *
 * `claimed` (this call's verdicts) overrides the automatic acKey match, because the agent makes
 * the coverage call, not the CLI: a task can carry an AC it never had the text of.
 *
 * `candidates` (default none) are offered under an AC no linked task covers — see `acCandidates`.
 * Empty is the whole no-candidate contract: a board with nothing to offer prints not one extra
 * line. The read-only board and the "criteria with no verdict" refusal pass them; the other
 * refusals pass none on purpose (see the note on b1sdma971ptwsiwmkum4).
 *
 * `met` (default none) are the message's PERSISTED met citations (`MessageAcMet`) — the only part
 * of this board that is not recomputed from the current call. It is what makes judged-and-met
 * legible as something other than never-judged (`⬜`), and it counts as answered in the header.
 * Passed by the read-only/page render ONLY: the `fulfilled: true` refusals below demand an
 * `acVerdicts` entry per criterion, and a citation is not one, so showing a met AC as answered
 * there would print a board that contradicts the refusal standing next to it.
 * `verdictReason` (default none) is the message's PERSISTED verdict rationale
 * (`MessageRecord.verdict_reason`) — WHY the verdict was reached, about the verdict as a whole, so
 * it prints as its own line under the criteria rather than glued to one of them. Passed by the
 * read-only/page render only, for the same reason as `met`.
 * Still PURE — the citations and the rationale ride on the `MessageRecord` the call site already
 * holds; nothing here reads the database (task 39by4oxrs1fa485h8lub).
 */
function renderMessageAcBoard(
  criteria: string[],
  linked: TaskRecord[],
  claimed: Map<number, string>,
  states: Map<string, EffectiveTaskState>,
  candidates: AcCandidate[] = [],
  met: MessageAcMet[] = [],
  verdictReason?: string,
): string {
  const covered = coveredAcs(criteria, linked);
  // `met` is `?? []`-guarded at every call site: `ac_met` does not exist on any message row
  // written before the field was defined (`DEFINE FIELD` does not backfill), so it reads NONE.
  const metByAc = new Map<number, MessageAcMet>(met.map(c => [c.ac, c]));
  const answered = criteria.filter((_, i) => claimed.has(i + 1) || metByAc.has(i + 1)).length;
  /** Distinct carriers in first-appearance order, with every AC each one carries. */
  const footer: { task: TaskRecord; acs: number[] }[] = [];
  const lines = [
    `ACs of this message (${answered}/${criteria.length} answered) — which linked task covers each, and what it verified:`,
  ];
  criteria.forEach((c, i) => {
    const n = i + 1;
    const claim = claimed.get(n);
    const citation = metByAc.get(n);
    const carriers = claim ? linked.filter(t => shortId(t.id) === claim) : (covered.get(n) ?? []);
    lines.push(`  ${n}. ${claim || citation ? '✓' : '⬜'} ${c}`);
    if (citation) {
      // A citation ends this AC's row: it is a recorded VERDICT that the criterion is met, so
      // neither the "no linked task records this AC" prompt nor a candidate offer applies, and the
      // cited task owes nothing (it is not added to the carrier footer either — it has no AC of
      // this message to answer for).
      lines.push(
        `       met — delivered by ${shortId(citation.task)}, which was already finished when verdict was given` +
          ' (read-only citation: nothing was created and nothing is owed)',
      );
      return;
    }
    if (carriers.length === 0) {
      lines.push(
        '       (no linked task records this AC — name any EXISTING task that carries it with',
      );
      lines.push(
        `       {"fulfilled":false,"gaps":[{"ac":${n},"task":"<id>"}]} ({"page":"search","query":"..."} finds it), or it is new gap)`,
      );
      for (const cand of candidates) {
        const relation =
          cand.task.parent?.toString() === cand.via.id.toString()
            ? `child of ${shortId(cand.via.id)}`
            : `descendant of ${shortId(cand.via.id)}`;
        lines.push(
          `       ? candidate ${shortId(cand.task.id)} [${shownState(cand.task, states)}] ` +
            `"${orderText(cand.task)}" — ${relation}, no edge to this message`,
        );
      }
      return;
    }
    // Best-recorded carrier first. When several tasks genuinely hold this AC's text, WHICH arrow
    // the eye lands on first decides what gets read, and a stamped carrier beats one with only
    // notes, which beats one with nothing (waekweko9u8xelu0im9j). Attribution is untouched — every
    // carrier is still printed, this only orders them.
    const ordered = [...carriers].sort((a, b) => verificationRank(b) - verificationRank(a));
    for (const t of ordered) {
      lines.push(`       ↳ ${shortId(t.id)} [${shownState(t, states)}] "${orderText(t)}"`);
      const key = t.id.toString();
      const seen = footer.find(e => e.task.id.toString() === key);
      if (seen) seen.acs.push(n);
      else footer.push({ task: t, acs: [n] });
    }
    for (const row of unrecordedCarrierAdvisory(ordered, linked, states)) lines.push(row);
  });
  // The recorded rationale, as the VERDICT's own line: it explains the judgement as a whole (a
  // green reached on substance over an AC's literal wording), so nesting it under any single
  // criterion would misattribute it.
  if (verdictReason) {
    lines.push('');
    lines.push(`Recorded rationale for verdict: ${verdictReason}`);
  }
  // The verification, ONCE per distinct carrier, in first-appearance order. Nested under each AC
  // it cost msg:2x6lyqi0kkc5u1p5d5rq three identical ~1.5KB copies of one three-criterion block
  // (task 4owvz9nq8k0adrjdiofk), and the copy under AC 1 restated all three criteria, so the
  // heading and the text under it disagreed about what was being verified. A footer over "print it
  // under the FIRST AC only" because that alternative makes one AC fat and the rest thin, and puts
  // the block wherever AC ordering happens to put it; a footer is one stable place to read.
  if (footer.length > 0) {
    lines.push('');
    lines.push(
      "What each covering task verified — ONCE per task (↳ rows above name each AC's carrier):",
    );
    for (const { task, acs } of footer) {
      lines.push(
        `  ${shortId(task.id)} [${shownState(task, states)}] "${orderText(task)}"` +
          `  (covers AC ${acs.join(', ')})`,
      );
      // The no-stamp fallback lives HERE, not inline, for the same reason the block does: inline it
      // would print once per AC, so a carrier of three ACs would say it three times.
      lines.push(
        verificationRecordOrPointer(task)
          .split('\n')
          .map(l => `      ${l}`)
          .join('\n'),
      );
    }
  }
  // …and the linked DONE tasks that carry NO AC of this message. Without this section they are
  // UNREADABLE from the board whenever the arrowed carrier is itself stamped: the footer above is
  // built from carriers only, and `unrecordedCarrierAdvisory` is silent by its own rule once a
  // carrier holds a stamp. Measured (m4lrq4f0rq81qf8slpmn) on msg:750vxw06zlup71p0iq5c, where both
  // linked tasks were stamped: the board printed 090vlwa02q820heqm40c's stamp — three checks whose
  // own notes say the on-screen thing its criterion is about was never rendered — and not one line
  // of p60iygx2u0itw9zwpfn3, which held the same-day RENDERED evidence. The true verdict took a
  // separate {"page":"show"} on a task the board had not named.
  //
  // Printed rather than RANKED, and that is the answer to "is stamp PRESENCE the right rank
  // signal": it is the most that can be measured (`criteriaVerifiedBlock` is a literal; nothing
  // machine-readable separates a stamp quoting a tsc run from one quoting a screenshot, and a
  // task's own `check` line is self-reported either way), so the fix is to stop making the ranking
  // load-bearing. Every linked done task's record reaches the reader, who is the only judge of
  // which evidence answers the criterion. Attribution is still never invented — this section says
  // out loud that these tasks carry no AC of this message.
  const attributed = new Set(footer.map(e => e.task.id.toString()));
  const alsoDone = linked.filter(
    t => !attributed.has(t.id.toString()) && shownState(t, states) === 'done',
  );
  if (alsoDone.length > 0) {
    lines.push('');
    lines.push(
      'Also linked and DONE, carrying no AC of this message — NOT attributed to any criterion above,' +
        ' but read before calling one gap:',
    );
    for (const task of alsoDone) {
      lines.push(`  ${shortId(task.id)} [${shownState(task, states)}] "${orderText(task)}"`);
      lines.push(
        verificationRecordOrPointer(task)
          .split('\n')
          .map(l => `      ${l}`)
          .join('\n'),
      );
    }
  }
  return lines.join('\n');
}

async function renderFulfillmentPage(db: Surreal, m: MessageRecord, note?: string): Promise<void> {
  const linked = await getTasksLinkingMessage(db, m.id);
  const linkedStates = await effectiveStatesFor(db, linked);
  const criteria = messageCriteria(m);
  // Fetched HERE, not inside the renderer: `renderMessageAcBoard` is pure and has five other call
  // sites on the verdict path whose output must not change (task 39by4oxrs1fa485h8lub).
  const candidates = await acCandidates(db, linked);
  console.log(stepLine({ page: 'fulfillment', message: shortId(m.id) }));
  console.log('');
  if (note) console.log(`${note}\n`);
  // Read straight by id, this board is reachable while linked work is still open — a follow-up
  // filed with `capture`'s "followUpOf" is exactly that — and must not claim it is all done.
  const unfinished = linked.filter(t => isLiveState(t.state)).length;
  console.log(
    unfinished > 0
      ? `Step: fulfillment — ${unfinished} linked task${unfinished === 1 ? '' : 's'} unfinished. No verdict until ${unfinished === 1 ? 'it lands' : 'they land'}.`
      : 'Step: fulfillment — all tasks done. Request implemented IN FULL?',
  );
  console.log(fencedMessage(m));
  console.log('');
  if (linked.length > 0) {
    console.log(
      `Linked${unfinished > 0 ? '' : ' (done)'}:\n${linked.map(t => taskRowFrom(t, linkedStates)).join('\n')}`,
    );
  } else {
    console.log('No live linked tasks — confirm handled or spawn work.');
  }
  console.log('');
  console.log(
    renderMessageAcBoard(
      criteria,
      linked,
      new Map(),
      linkedStates,
      candidates,
      m.ac_met ?? [],
      m.verdict_reason,
    ),
  );
  console.log('');
  console.log('Verdict — one answer PER AC above, never one flag for whole message:');
  if (linked.length > 0) {
    console.log(
      `  "fulfilled": true, "acVerdicts": [${criteria
        .map((_, i) => `{"ac":${i + 1},"task":"<linked task that covers it>"}`)
        .join(',')}]`,
    );
    console.log(
      "      — read each covering task's verification above; if it does not actually satisfy AC, that AC is gap.",
    );
  } else {
    console.log(
      '  "fulfilled": true, "confirm": true    — no linked task recorded anything; verdict is your own check',
    );
  }
  console.log(
    '  "fulfilled": false, "gaps": [{"ask":"...","verify":"...","summary":"..."}]  — new gap tasks',
  );
  console.log(
    '  "fulfilled": false, "gaps": [{"ac":1,"task":"<existing task>"}]  — that AC is uncovered HERE, but existing task already carries it: records it, creates nothing',
  );
  console.log(
    '      — task does NOT have to be linked to this message yet; {"page":"search","query":"..."} finds it. That is verdict for work already tracked elsewhere.',
  );
  console.log(
    '      — LIVE task named there now OWES that AC; one already done/archived is recorded as read-only MET citation instead, so mixed verdict is ONE call.',
  );
  console.log('');
  console.log(
    `Re-read this board without touching anything: {"page":"fulfillment","message":"${shortId(m.id)}","probe":true} — that call writes nothing and routes nowhere. Verdict is the only thing "probe" cannot carry.`,
  );
  console.log('{"help":"contract"}');
}

/** The link-verdict payload, quoted verbatim by every refusal that has to teach it (see
 * GapDraft). One definition, because four separate refusals reach for it. */
const GAP_LINK_SHAPE = '{"gaps":[{"ac":<N>,"task":"<existing-id>"}]}';

/**
 * The tail of every fulfillment VERDICT — the `fulfilled: true` receipt and the gap-creation one.
 *
 * A verdict is a JUDGEMENT about ONE message, not a dispatch, so it ends at its own receipt and
 * offers the queue as a payload the caller can choose to send. It used to end with
 * `return runRouter(db, state)`, which is the same defect `captureTail` documents and the same
 * CLAIM INVARIANT it rests on (see `capture`'s tail below): a page rendering on somebody else's behalf may DISPLAY what is next and
 * must never start it. Measured 2026-09-07 on the build before this (task r04t496rzsrmqu1d357l),
 * with `state` — `role` included — forwarded straight through:
 *  - `"role":"triage"`/no role: the router rendered the next UNPROCESSED message's whole triage
 *    board, template included, under the verdict's own receipt. That handed a triage worker a
 *    SECOND message in the same turn (against one-item-per-worker), and it buried the receipt:
 *    with the board in between, the receipt fell outside `VERDICT_TAIL_WINDOW`, so the only thing
 *    left in the last twenty lines was `withVerdictTrailer`'s one-line repeat — `✓ 1 gap task(s)
 *    linked to msg:…:` with the id rows left behind above the board. A reporter read that as a
 *    REFUSAL handing back a fresh board and had to find the created task with a second
 *    `{"page":"search"}` (note dx0b9003). The "board printed ABOVE the trailer" and the "empty
 *    list after the colon" were one and the same artifact: that repeat, not an ordering bug.
 *  - and the render MUTATED. `renderTriagePage` re-stamps `triage_started_at` on every non-probe
 *    render (:1625), so the tail CHECKED OUT the next message on somebody else's behalf. Measured
 *    on the parent build with the same fixture: the unrelated message came back stamped
 *    `triage_started_at`, and it comes back unstamped here. So this is `captureTail`'s claim
 *    defect at message grain, not only a legibility one.
 * It is NOT `captureTail`'s task-grain phantom: the router's CLAIM-ON-READ branch needs
 * `role === 'task'`, and the lane guard at the single seam (`runStep`, "this is triage work")
 * refuses `"role":"task"` on this page before the handler runs — measured 2026-09-07, the request
 * never reaches here. A role-less or `"role":"triage"` verdict skips that branch. The hint is
 * still the READ-ONLY form on purpose: a plain `{}` or `"role":"triage"` router call checks the
 * queue head out for the same reason, so offering it bare would just move the checkout one call
 * later.
 */
function fulfillmentVerdictTail(): number {
  console.log(
    'Verdict judges ONE message and stops there — nothing else was touched and nothing was picked up. ' +
      'Next message when you are ready: {"role":"triage","page":"triage"} · list queue without checking anything out: {"role":"triage","page":"triage","probe":true}',
  );
  return 0;
}

async function runFulfillment(db: Surreal, state: StepState): Promise<number> {
  // `"probe": true` means what it means on the router and the triage page: LOOK, without becoming
  // the thing that was looked at (see `StepState.probe`). It is accepted here because reading the
  // AC board had no guaranteed-inert call — a named message renders read-only today, but the
  // caller could not know that before sending it, and the reflex every worker brief teaches is to
  // add "probe" to anything that might route. So a verdict is the ONE thing it cannot carry: the
  // verdict is the page's write, and letting it through under a no-write word would make the word
  // worthless everywhere it already holds.
  if (state.probe === true && state.fulfilled !== undefined) {
    const probeEcho = { page: 'fulfillment', ...(state.message ? { message: state.message } : {}) };
    return promptError(
      { ...probeEcho, probe: true, fulfilled: state.fulfilled },
      '"probe": true reads board; it cannot carry verdict ("fulfilled" writes).',
      `${resendLine({ ...probeEcho, probe: true })} to read board, then send verdict WITHOUT "probe".`,
      '{"help":"fulfillment"} = per-AC verdict.',
    );
  }
  let message: MessageRecord | null = null;
  if (state.message) {
    message = await findMessageByShortId(db, state.message);
    if (!message)
      return promptError(
        { page: 'fulfillment' },
        `message "${state.message}" not found.`,
        "Send step '{}' to see current fulfillment-ready message. If none, router picks it up automatically.",
        '{"help":"fulfillment"} = contract check flow.',
      );
  } else {
    message = (await fulfillmentReady(db))[0] ?? null;
    if (!message) return runRouter(db, state);
  }

  // WHY the verdict was reached, trimmed once for every path below. Refused empty rather than
  // stored: a blank rationale on the record is worse than none, because it reads as "explained".
  const reason = state.reason?.trim();
  if (state.reason !== undefined && !reason) {
    return promptError(
      {
        page: 'fulfillment',
        message: shortId(message.id),
        ...(state.fulfilled !== undefined ? { fulfilled: state.fulfilled } : {}),
      },
      '"reason" is empty — nothing was recorded.',
      'Say WHY this verdict was reached (what AC was judged against, or why its literal wording was not test), or leave "reason" out entirely: verdict that rests on recorded per-AC checks alone needs no prose.',
      '{"help":"fulfillment"} = per-AC verdict.',
    );
  }
  if (state.fulfilled === undefined) {
    if (reason) {
      // A rationale is part of a VERDICT, so it has nothing to attach to on the read-only render —
      // and dropping it in silence is the defect this field exists to fix, not one to repeat.
      return promptError(
        { page: 'fulfillment', message: shortId(message.id), reason },
        '"reason" records why VERDICT was reached — this call carries no verdict, so there is nothing for it to explain.',
        `Send it WITH verdict: ${resendLine({ page: 'fulfillment', message: shortId(message.id), fulfilled: true, reason })} (it is accepted on "fulfilled": false too).`,
        '{"help":"fulfillment"} = per-AC verdict.',
      );
    }
    await renderFulfillmentPage(db, message);
    return 0;
  }
  const msgSid = shortId(message.id);
  if (state.fulfilled) {
    // ─── Per-AC verdict, enforced ────────────────────────────────────────────────────────────
    // `"fulfilled": true` alone was one boolean standing for the WHOLE request — it never said
    // which part of the ask was checked or what that showed, the same bulk self-attestation the
    // complete page retired with `acDecisions`. The message's unit of verification is its triage
    // AC BOARD, so the answer is per AC: which linked task carries it. The board above quotes
    // each named task's own `Criteria verified` stamp, so this costs reading, not re-checking —
    // and an AC no finished task covers reads as what it is, a gap.
    const linked = await getTasksLinkingMessage(db, message.id);
    const linkedStates = await effectiveStatesFor(db, linked);
    const criteria = messageCriteria(message);
    const claimed = new Map<number, string>(
      (state.acVerdicts ?? []).map(v => [v.ac, (v.task ?? '').trim().replace(/^task:/, '')]),
    );
    const echo = {
      page: 'fulfillment',
      message: msgSid,
      fulfilled: true,
      ...(state.acVerdicts ? { acVerdicts: state.acVerdicts } : {}),
      ...(reason ? { reason } : {}),
    };
    if (linked.length === 0) {
      // Shape (b) of fulfillmentReady: the linked tasks were archived/deleted, so there is no
      // recorded verification to point at and no task id that could be named. Refusing here would
      // strand the message permanently (the 2026-07-08 bug) — so the verdict stays available, but
      // as an explicit second call that states out loud what it rests on.
      if (state.confirm !== true) {
        return promptError(
          echo,
          `msg:${msgSid} has NO live linked task — nothing recorded verification, so "fulfilled": true would rest on your reading alone.\n${renderMessageAcBoard(criteria, linked, claimed, linkedStates)}`,
          `Check each criterion above against actual artifact now, then add "confirm":true and re-send. Any criterion that is NOT met is gap: {"fulfilled":false,"gaps":[{"ask":"...","verify":"...","summary":"..."}]}.\n  ${resendLine({ ...echo, confirm: true })}`,
          '{"help":"fulfillment"} = per-AC verdict.',
        );
      }
    } else {
      const outOfRange = [...claimed.keys()].find(n => n < 1 || n > criteria.length);
      if (outOfRange !== undefined) {
        return promptError(
          echo,
          `"ac" index ${outOfRange} is out of range — msg:${msgSid} has ${criteria.length} criteri${criteria.length === 1 ? 'on' : 'a'}.`,
          `Use indices 1..${criteria.length}.\n${renderMessageAcBoard(criteria, linked, new Map(), linkedStates)}`,
          '{"help":"fulfillment"} = per-AC verdict.',
        );
      }
      const linkedSids = linked.map(t => shortId(t.id));
      const stranger = [...claimed.entries()].find(([, t]) => !linkedSids.includes(t));
      if (stranger) {
        return promptError(
          echo,
          `AC ${stranger[0]} names "${stranger[1] || '(nothing)'}", which is not task linked to msg:${msgSid} — task that never carried this message cannot be what fulfilled it.`,
          `Name one of its linked tasks: ${linkedSids.join(', ')} — or, if none of them covers that AC, it is gap: {"fulfilled":false,"gaps":[{"ask":"...","verify":"...","summary":"..."}]}.`,
          '{"help":"fulfillment"} = per-AC verdict.',
        );
      }
      const unanswered = criteria.map((_, i) => i + 1).filter(n => !claimed.has(n));
      if (unanswered.length > 0) {
        const next = unanswered[0];
        // The only refusal whose board gains CANDIDATES: its fix line offers just two ways out
        // (name a linked task, or declare a gap), so a live descendant that could carry the AC
        // once linked is a real third option the caller cannot see otherwise. The other two
        // refusals stay candidate-free on purpose — see the note on b1sdma971ptwsiwmkum4.
        const candidates = await acCandidates(db, linked);
        return promptError(
          echo,
          `msg:${msgSid} has ${unanswered.length} criteri${unanswered.length === 1 ? 'on' : 'a'} with no verdict — "fulfilled": true would be claiming ${unanswered.length === 1 ? 'it' : 'them'} unchecked.\n${renderMessageAcBoard(criteria, linked, claimed, linkedStates, candidates)}`,
          `Read what covering task above actually verified for criterion ${next} — "${criteria[next - 1]}" — and record whose work carries it: ` +
            `"acVerdicts": [{"ac":${next},"task":"<one of ${linkedSids.join(', ')}>"}] — one entry per criterion; keep entries you already sent and re-send. ` +
            'If no finished task actually delivers that criterion, do NOT force verdict through — it is gap: ' +
            '{"fulfilled":false,"gaps":[{"ask":"...","verify":"...","summary":"..."}]}.',
          '{"help":"fulfillment"} = per-AC verdict.',
        );
      }
    }
    await markMessageAddressed(db, message.id);
    // Written on the verdict's own call, never as a follow-up: a rationale that arrives separately
    // is a rationale for a verdict already on the record without one.
    if (reason) await recordMessageVerdictReason(db, message.id, reason);
    // A verdict was given, so `requeueUntaskedMessages` must leave it alone: without this a message
    // whose tasks were deleted was reopened by the next sweep (34 messages, 2026-11-03).
    await recordMessageVerdictBy(db, message.id, state.role ?? 'unstated');
    console.log(stepLine({ ...echo, ...(state.confirm === true ? { confirm: true } : {}) }));
    console.log(
      `✓ msg:${msgSid} addressed — fulfilled in full (${criteria.length} criteri${criteria.length === 1 ? 'on' : 'a'}, each answered).`,
    );
    console.log('');
    return fulfillmentVerdictTail();
  }
  // ─── `acVerdicts` does not travel with a FALSE verdict ───────────────────────────────────────
  // It is read in exactly one place, the `state.fulfilled` branch above, so on this path it used
  // to be dropped in silence — echoed away, nothing written, nothing refused (measured on
  // msg:gxjkxw4oalwswof47qsk, where a MET AC 2 stayed an unanswered checkbox forever). Recording
  // it under THIS field is still not the fix: a mixed verdict is said in the vocabulary of `gaps`,
  // one list, one entry per AC — a live task named there is work it now owes, and a FINISHED one
  // is a read-only met citation (`metGaps` below, persisted as `message.ac_met`). Keeping one
  // field for that is what lets the rewrite in the fix line below be a straight move.
  if (state.acVerdicts && state.acVerdicts.length > 0) {
    const asGaps = [
      ...(state.gaps ?? []),
      ...state.acVerdicts.map(v => ({
        ac: v.ac,
        task: (v.task ?? '').trim().replace(/^task:/, ''),
      })),
    ];
    return promptError(
      {
        page: 'fulfillment',
        message: msgSid,
        fulfilled: false,
        acVerdicts: state.acVerdicts,
        ...(state.gaps ? { gaps: state.gaps } : {}),
      },
      `"acVerdicts" is only meaningful with "fulfilled": true, where it records which linked task carries each AC of message being addressed IN FULL — on false verdict it is read nowhere, so ${state.acVerdicts.length === 1 ? 'this entry' : `these ${state.acVerdicts.length} entries`} would be silently dropped.`,
      `MIXED verdict is one "gaps" list: move each MET criterion into it as ${GAP_LINK_SHAPE} — that names existing task that delivered it and creates nothing (LIVE task is recorded as owing that AC; task already done/archived is recorded as read-only MET citation) — and keep genuine gap as its own entry.\n  ${resendLine({ page: 'fulfillment', message: msgSid, fulfilled: false, gaps: asGaps })}`,
      '{"help":"fulfillment"} = per-AC verdict.',
    );
  }
  // fulfilled: false — check for stale requirements first
  const gaps = state.gaps ?? [];
  if (gaps.length === 0) {
    return promptError(
      { page: 'fulfillment', message: msgSid, fulfilled: false },
      '"fulfilled": false needs "gaps": [...] — one entry per uncovered AC, in EITHER shape.',
      'NEW task for gap: {"gaps":[{"ask":"Add dark mode toggle","verify":"Dark mode button renders","summary":"UI: dark mode"}]}. ' +
        `EXISTING live task already carries that AC (creates nothing): ${GAP_LINK_SHAPE} — find it with {"page":"search","query":"..."}.`,
      '{"help":"fulfillment"} = contract. {"help":"extract"} = per-gap fields (ask, verify, summary).',
    );
  }
  const gapCriteria = messageCriteria(message);
  // Validated copies, so the creation loop below sees the three fields as required strings
  // (a `for` guard does not narrow `GapDraft`'s optionals at the later use site).
  const filledGaps: { ask: string; verify: string; summary: string }[] = [];
  /** The LINK half of the verdict (see GapDraft): AC `ac` is uncovered, and this existing live
   * task is what carries it. Resolved before any write, so the call stays all-or-nothing. */
  const linkedGaps: { ac: number; task: TaskRecord }[] = [];
  /** The MET half: the named task is already DONE/archived, so AC `ac` is not a gap at all — it
   * was delivered. Recorded as a read-only citation, resolved here with everything else so the
   * call stays all-or-nothing. */
  const metGaps: { ac: number; task: TaskRecord }[] = [];
  for (const gap of gaps) {
    if (gap.task !== undefined) {
      if (gap.ask !== undefined || gap.verify !== undefined || gap.summary !== undefined) {
        return promptError(
          { page: 'fulfillment', message: msgSid, fulfilled: false },
          'gap entry is EITHER new task ("ask"/"verify"/"summary") or existing one ("ac"/"task") — this one is both.',
          `Naming task records AC against work that already exists and creates nothing; three prose fields file NEW board. Send them as separate entries. Link shape: ${GAP_LINK_SHAPE}.`,
          '{"help":"fulfillment"} = contract.',
        );
      }
      if (gap.ac === undefined || gap.ac < 1 || gap.ac > gapCriteria.length) {
        return promptError(
          { page: 'fulfillment', message: msgSid, fulfilled: false },
          `gap that names task "${gap.task}" needs "ac": 1..${gapCriteria.length} — WHICH criterion of msg:${msgSid} that task carries.`,
          `Without it nothing records what task now owes. Shape: ${GAP_LINK_SHAPE}.`,
          '{"help":"fulfillment"} = contract. {"help":"acs"} = indexing.',
        );
      }
      const target = await findTaskByShortId(db, gap.task.trim().replace(/^task:/, ''));
      if (!target) {
        return promptError(
          { page: 'fulfillment', message: msgSid, fulfilled: false },
          `task "${gap.task}" not found — nothing recorded (all-or-nothing).`,
          'Check short id. Use {"page":"search","query":"..."} to find task that carries this AC — it does NOT have to be linked to this message already.',
          '{"help":"fulfillment"} = contract.',
        );
      }
      // A DONE/archived target is a MET citation, not a gap link — task vlj2yhj4f8e5xlpaaoyt.
      // This used to be a flat refusal ("a finished task cannot carry AC N, which this call calls
      // a gap") whose fix line sent the caller to `"fulfilled": true` + `acVerdicts`, which in
      // turn refuses until EVERY criterion is answered. So a message with one genuine gap and one
      // AC delivered by finished work had NO verdict that stated both facts, and the met AC stayed
      // an empty checkbox forever (measured on msg:gxjkxw4oalwswof47qsk). It is recorded instead —
      // as a citation, and only a citation: no AC is appended to the cited task and its state is
      // untouched, because a criterion that is already met is not work anybody owes. A LIVE target
      // keeps the owed-work semantics of the branch below, unchanged.
      if (target.state === 'done' || target.state === 'archived') {
        metGaps.push({ ac: gap.ac, task: target });
        continue;
      }
      linkedGaps.push({ ac: gap.ac, task: target });
      continue;
    }
    if (!gap.ask || !gap.verify || !gap.summary) {
      return promptError(
        { page: 'fulfillment', message: msgSid, fulfilled: false },
        'each gap needs "ask", "verify", and "summary" — all-or-nothing.',
        `Example: {"gaps":[{"ask":"Add dark mode toggle","verify":"Dark mode button renders","summary":"UI: dark mode"}]}. If existing live task already carries AC, name it instead — ${GAP_LINK_SHAPE} creates nothing.`,
        '{"help":"fulfillment"} = contract.',
      );
    }
    const summaryRefused = summaryRefusal(
      { page: 'fulfillment', message: msgSid, fulfilled: false },
      gap.summary,
    );
    if (summaryRefused !== undefined) return summaryRefused;
    filledGaps.push({ ask: gap.ask, verify: gap.verify, summary: gap.summary });
  }

  // Before creating gap tasks: show following messages so agent can check if gaps are stale.
  // USER messages only, the same provenance filter every other lifecycle gate applies
  // (db/messages.ts): only the user can supersede their own ask, and since the transcript sweep
  // began storing the agent's own statements this is the one gate a `claude` row could still
  // reach — where it would both force the confirm round-trip and print the agent's own words back
  // as if they were a later request.
  //
  // "Newer than this one" is a WHERE clause, not a post-filter: the unfiltered read returned
  // every user message ever logged (970 rows, 11 ms) to keep the handful that follow this one.
  // The comparison is also STRICTER in the database — `created_at > $at` compares two real
  // `datetime`s at full precision, where the JS side had to go through `msOf` because a raw `>`
  // on two `DateTime`s compares the ISO strings they stringify to, and those TRIM trailing
  // zeros (`…:43.47Z` next to `…:43.474Z`), so `Z` (0x5A) beats `4` and the EARLIER row reads
  // as the later one whenever its millisecond ends in 0. The query runs only when there is a
  // gap to create — `following` is read nowhere else.
  const following =
    filledGaps.length === 0
      ? []
      : ((
          await db.query<[MessageRecord[]]>(
            "SELECT * FROM message WHERE (author = NONE OR author = 'user') " +
              'AND created_at > $at AND id != $self ORDER BY created_at ASC, id ASC',
            { at: message.created_at, self: message.id },
          )
        )[0] ?? []);

  // CREATION only. The gate exists because later messages may have made the gap work pointless,
  // and a link verdict creates no work: it records an AC against a task that already exists,
  // idempotently (`array::union` both sides). Charging it a round trip would be pure friction —
  // the same reason triage's `"link"` has never had one.
  if (filledGaps.length > 0 && following.length > 0 && !state.confirm) {
    console.log(
      stepLine({
        page: 'fulfillment',
        message: msgSid,
        fulfilled: false,
        gaps: state.gaps,
        ...(reason ? { reason } : {}),
      }),
    );
    console.log('');
    console.log('Gaps found. But later messages may have made these requirements stale.');
    console.log('');
    console.log('Original message:');
    console.log(fencedMessage(message));
    console.log('');
    console.log('Following messages (newer) that may supersede gaps:');
    for (const m of following) {
      console.log(fencedMessage(m));
    }
    console.log('');
    console.log('If later messages superseded these gaps → send {"fulfilled":true} (stale).');
    console.log('If gaps are real misses → re-send with "confirm": true to create gap tasks.');
    console.log(
      resendLine({
        page: 'fulfillment',
        message: msgSid,
        fulfilled: false,
        gaps: state.gaps,
        ...(reason ? { reason } : {}),
        confirm: true,
      }),
    );
    return 0;
  }

  // AFTER every `promptError` of this branch and above the receipts, exactly where the
  // `fulfilled: true` verdict puts its own echo (:2755) — not squeezed against the
  // `return runRouter` below it. `pageOutput` slices from a page's STEP line to the NEXT one, so
  // an echo printed after the receipts would leave this page's slice holding nothing but the
  // router's render, while the `✓ N gap task(s) linked` receipt folded
  // into the PRECEDING request's slice — the very indistinguishability 4gqm89stvrjnz2wbu0jq
  // exists to remove. Still before the tail call, so `lastStepState()` keeps returning the page
  // the caller was routed to. Cannot double-print with the staleness prompt's identical echo
  // above: that branch `return 0`s, so the two are mutually exclusive (verified 2026-09-07).
  // Same field set as that echo, so the two fulfillment lines read alike.
  console.log(
    stepLine({
      page: 'fulfillment',
      message: msgSid,
      fulfilled: false,
      gaps: state.gaps,
      ...(reason ? { reason } : {}),
    }),
  );
  // Same call as the verdict it explains, on this side too — a mixed verdict is exactly where a
  // substance-over-wording judgement hides (the true side is not the only one that needs saying).
  if (reason) await recordMessageVerdictReason(db, message.id, reason);
  for (const { ac, task } of linkedGaps) {
    // markProcessed: false, same as triage's link — this verdict resolves ONE AC and does not
    // close the message. It also makes the task VISIBLE on this board next time: `linked` is
    // exactly the tasks with a message edge, which is why a task split out of a linked one could
    // not be named at all before this existed.
    await appendMessageToTask(db, task.id, message.id, { markProcessed: false });
    // A link widens the contract: this existing task now also owes AC `ac` of this message.
    await appendAcToTask(db, task.id, gapCriteria[ac - 1]);
    await notifyRunningAgent(
      db,
      task,
      state,
      `msg:${msgSid} was recorded against this task as carrier of AC ${ac} while you were working it: "${clampNotice(gapCriteria[ac - 1])}". ` +
        `New AC — reconsider title/summary/tags: {"page":"revise","task":"${shortId(task.id)}",...}.`,
      // The fulfillment PAGE is the lane, whatever `role` the caller sent — same as triage.
      'triage',
    );
  }
  if (linkedGaps.length > 0) {
    const linkStates = await effectiveStatesFor(
      db,
      linkedGaps.map(g => g.task),
    );
    console.log(
      `✓ ${linkedGaps.length} AC(s) of msg:${msgSid} recorded against existing task(s) — nothing created:`,
    );
    for (const { ac, task } of linkedGaps) {
      console.log(`  AC ${ac} → ${taskRowFrom(task, linkStates).trimStart()}`);
    }
    console.log('');
  }

  // The MET half of the same verdict. ONE write for the whole batch (last-write-wins per AC) and
  // nothing at all against the cited tasks — no message edge, no appended AC, no notification: a
  // citation states that a criterion was already delivered, and a finished task cannot be told to
  // reconsider its title over work it has already shipped.
  if (metGaps.length > 0) {
    await recordMessageAcMet(
      db,
      message.id,
      metGaps.map(({ ac, task }) => ({ ac, task: task.id })),
    );
    const metStates = await effectiveStatesFor(
      db,
      metGaps.map(g => g.task),
    );
    console.log(
      `✓ ${metGaps.length} AC(s) of msg:${msgSid} recorded as MET by finished task(s) — read-only citation, nothing created and nothing owed:`,
    );
    for (const { ac, task } of metGaps) {
      console.log(`  AC ${ac} met → ${taskRowFrom(task, metStates).trimStart()}`);
    }
    console.log('');
  }

  const created: TaskRecord[] = [];
  for (const gap of filledGaps) {
    const task = await insertTask(db, {
      title: gap.ask,
      summary: gap.summary,
      verify: gap.verify,
      original: message.text,
    });
    await appendMessageToTask(db, task.id, message.id);
    created.push(task);
  }
  if (created.length > 0) {
    const gapStates = await effectiveStatesFor(db, created);
    // ONE console.log, count line and id rows together — not two. `withVerdictTrailer` repeats the
    // LOGICAL string of the last line starting with `✓`, so as two calls the repeat was the bare
    // `✓ N gap task(s) linked to msg:…:` with the ids stranded in the call above it: a receipt
    // naming a count and nothing else, which is exactly how task r04t496rzsrmqu1d357l was
    // reported ("colon, then nothing"). Joined, any future repeat carries the ids too —
    // `clampVerdict` flattens the newline, so the rows survive as one readable line.
    console.log(
      [
        `✓ ${created.length} gap task(s) linked to msg:${msgSid}:`,
        ...created.map(t => taskRowFrom(t, gapStates)),
      ].join('\n'),
    );
    console.log('');
  }
  return fulfillmentVerdictTail();
}

// ─── lifecycle pages ─────────────────────────────────────────────────────────

/** A possible duplicate surfaced during `capture`'s pre-insert check. `similarity` is present only
 * for semantic (embedding) hits — absent means the candidate came from the cheap title-string
 * check alone. */
interface DuplicateCandidate {
  id: RecordId<'task'>;
  title: string;
  state: TaskState;
  similarity?: number;
}

/**
 * The tail of every successful `capture` path.
 *
 * THE CLAIM INVARIANT:
 * starting a task is a claim that some agent is working it, and only that agent may make it;
 * anything rendering on someone else's behalf may DISPLAY what is next and must never start it.
 * `capture` FILES an item — filing and dispatching are different intents — so it ends HERE and
 * never re-enters `runRouter`. It used to end with `return runRouter(db, state)`, forwarding the
 * caller's `role` and no `probe`, which put every `"role":"task"` capture straight through the
 * router's CLAIM-ON-READ branch: it started `nextLeaf`, a task the caller never named. That stole
 * a running worker's task once (49a3cglr910tfohm1206) and left a task in_progress with NO worker
 * behind it once (b835f9bmjlb8x0dmkh0w) — the phantom is the worse of the two, because an
 * in_progress row with no worker is indistinguishable from healthy work on every page that reads
 * it, so the queue stalls silently. Neither is reachable from a page that cannot dispatch.
 *
 * The receipt is also the LAST thing printed, on purpose: with a router page appended, a caller
 * reading the tail saw a task briefing and could not tell whether its item had been filed at all
 * (one worker needed a whole extra `{"page":"search"}` round trip to find out).
 */
function captureTail(receiptId: string, text: string): number {
  // `text`, not `title`: all three callers pass `orderText(<the row>)`, already reduced to one
  // line and already preferring the row's `summary`. It used to take the raw `title` — which on
  // this tracker is the whole FILING — so a capture whose request carried an explicit one-line
  // summary was still named by a 130-character clause torn off its own ask (note dx83b6af).
  // The page's ONLY STEP line on a success path. Measured 2026-09-06: none of the three callers
  // (merge, already-filed, created) echoes before returning here — the `capture` echoes further up
  // runCapture all sit on branches that `return 0` (missing field / unconfirmed / duplicate
  // report), so this cannot double-print. Without it `pageOutput(stdout,'capture')` threw on a
  // capture that had actually run.
  console.log(stepLine({ page: 'capture', task: receiptId }));
  console.log('');
  console.log(clampVerdict(`✓ filed ${receiptId} "${text}" — nothing else changed.`));
  console.log(
    `Capture files, it never starts anything. Work it: {"page":"start","task":"${receiptId}"} · what's next: {"page":"work"}`,
  );
  // A captured task has no message, so triage's AC board can never reach it and it would meet the
  // completion gate with only its done-when. The filer is the one who knows the criteria — say
  // where they go, in the receipt they are already reading.
  console.log(
    `No ACs yet — completion gate would check only done-when. Add them: {"page":"revise","task":"${receiptId}","acs":["<AC 1>","<AC 2>"]}`,
  );
  return 0;
}

/**
 * `capture`'s `"followUpOf"`: the filed task takes on every message the originating task carries.
 * Without it a worker's follow-ups linked to nothing, so the message's fulfillment board never
 * listed them and read `all tasks done` while the user's feature was still being built (message
 * u0zefopomnuoztg5z8vw: four follow-ups filed through capture, a board showing one task).
 */
async function linkFollowUp(
  db: Surreal,
  taskId: RecordId<'task'>,
  origin: TaskRecord | undefined,
): Promise<string | undefined> {
  if (!origin) return undefined;
  const messageIds = origin.messages ?? [];
  for (const messageId of messageIds) {
    await appendMessageToTask(db, taskId, messageId, { markProcessed: false });
  }
  return messageIds.length > 0
    ? `  Follow-up of ${shortId(origin.id)} — linked to ${messageIds.map(m => `msg:${shortId(m)}`).join(', ')}; ${messageIds.length === 1 ? 'its' : 'their'} fulfillment waits for this task.`
    : `  Follow-up of ${shortId(origin.id)}, which carries no message — nothing to link.`;
}

/** Prints `linkFollowUp`'s receipt line, when there is one. */
function printFollowUp(line: string | undefined): void {
  if (line) console.log(line);
}

/** The still-unprocessed message the harness spawned this triage worker on (`GUIDE_MESSAGE_ID`). */
async function assignedTriageMessage(db: Surreal): Promise<MessageRecord | undefined> {
  const id = (process.env.GUIDE_MESSAGE_ID ?? '').trim();
  if (id === '') return undefined;
  const message = await findMessageByShortId(db, id);
  return message && !message.processed_at ? message : undefined;
}

/** `capture` — Claude-initiated task (discovery-grade ask with no triggering message). */
async function runCapture(db: Surreal, state: StepState): Promise<number> {
  const carried: Record<string, unknown> = { page: 'capture' };
  for (const f of [
    'ask',
    'verify',
    'summary',
    'type',
    'tags',
    'tagDescriptions',
    'constraints',
    'followUpOf',
  ] as const) {
    if (state[f] !== undefined) carried[f] = state[f];
  }
  // USER REPORT (msg emlwiugftlk3l8t8jqr6): a triage worker filed its parked finding with
  // `capture`, so it landed at root, unlinked and unmarked, instead of first inside its parent.
  // USER REPORT (msg qovhd7gs4nfda746bm6m): a triage worker that never opened the triage page held
  // no lane stamp, so it captured its finding to root. Its assigned message counts as held too.
  const held =
    harnessRole() === 'triage'
      ? ((await heldTriageMessage(db)) ?? (await assignedTriageMessage(db)))
      : undefined;
  if (held) {
    const under = held.task_context
      ? ` It files finding as child of task ${shortId(held.task_context)}, served first.`
      : '';
    return promptError(
      carried,
      `You hold msg:${shortId(held.id)} in triage. capture files at ROOT, not linked to it.`,
      `File its work with triage verdict: {"page":"triage","message":"${shortId(held.id)}"}.${under}`,
      '{"help":"triage"} = how message becomes tasks.',
    );
  }
  let origin: TaskRecord | undefined;
  if (state.followUpOf !== undefined) {
    origin = (await findTaskByShortId(db, state.followUpOf.replace(/^task:/, ''))) ?? undefined;
    if (!origin) {
      return promptError(
        carried,
        `followUpOf "${state.followUpOf}" not found.`,
        'Name task you are working on — one this follow-up comes from.',
        '{"help":"capture"} = free-form task creation.',
      );
    }
  }
  // USER REPORT (msg qovhd7gs4nfda746bm6m): a finding is always made during some task, so a
  // harness worker's capture without "followUpOf" files as a finding of the task it runs on.
  const runTask = origin
    ? undefined
    : (process.env.GUIDE_TASK_ID ?? '').trim().replace(/^task:/, '');
  const runTaskRecord = runTask ? await findTaskByShortId(db, runTask) : undefined;
  const findingOf = runTaskRecord ? await findingHome(db, runTaskRecord.id) : undefined;
  // Unreachable through the CLI: `type` is a Type.Enum(feedback|task) in StepSchema, so
  // validateStepRequest rejects anything else at runStep's entry with the shared enum renderer.
  // Measured 2026-09-06: {"page":"capture","type":"bug"} prints `"type": "bug" is not valid. /
  // Use one of: feedback, task.` — this branch never runs. Kept as the drift backstop: the schema
  // enum and TYPE_TO_STATE are two independent copies of the same value list, and a value added
  // to the schema alone would make TYPE_TO_STATE[type] undefined, silently writing a task with
  // no state instead of erroring here.
  if (state.type !== undefined && !(state.type in TYPE_TO_STATE)) {
    return promptError(
      carried,
      `"type": "${state.type}" is not valid.`,
      'Use "task" or "feedback".',
      '{"help":"capture"} = free-form task creation.',
    );
  }
  for (const field of ['ask', 'verify', 'summary'] as const) {
    if (state[field] === undefined || String(state[field]).trim() === '') {
      console.log(stepLine(carried));
      console.log('');
      console.log(`Step: capture — field "${field}"`);
      console.log(performed(state, ['ask', 'verify', 'summary', 'type', 'tags', 'constraints']));
      const tagLine = await renderTagFreq(db, state.showTagDescriptions);
      if (tagLine) console.log(tagLine);
      console.log(
        'Tags: tag = reusable TOPIC many tasks share, never task, id or one-off detail. REUSE existing. New when none fit: one or two lowercase words ("webview", "worker-registry"). Zero OK. "showTagDescriptions": true = list with meanings.',
      );
      console.log('{"help":"tags"} = rules and best practices.');
      console.log(
        'Required: "ask","verify","summary". Optional: "type","tags","constraints". Then "confirm":true.',
      );
      // The list of field names alone cost a worker two more round trips (1sa8xjfoixn96ox2850g):
      // it does not show the shape, and it buried `"confirm":true` in prose. Print the same
      // example the ownership errors print, from `PAGE_EXAMPLES`.
      const captureExample = pageExample('capture');
      if (captureExample) console.log(captureExample);
      console.log(
        'If possible duplicate is then reported, "confirm":true alone creates NOTHING — re-send it with "duplicateAction":"create" (or "merge"/"link" + "duplicateTarget").',
      );
      console.log('{"help":"capture"} explains. {"help":"contract"} = rules.');
      return 0;
    }
  }
  const summaryRefused = summaryRefusal(carried, state.summary);
  if (summaryRefused !== undefined) return summaryRefused;
  if (state.confirm !== true) {
    console.log(stepLine(carried));
    console.log('');
    console.log('Confirm — review:');
    console.log(`  ask: ${state.ask}`);
    console.log(`  verify: ${state.verify}`);
    console.log(`  summary: ${state.summary}`);
    console.log(`  type: ${state.type ?? 'task (default)'}`);
    console.log(
      `  tags: ${normalizeList(state.tags).length > 0 ? normalizeList(state.tags).join(', ') : '(none)'}`,
    );
    console.log(`  constraints: ${state.constraints ?? '(none)'}`);
    console.log('');
    console.log('Add "confirm":true to create, or edit field first. Nothing is written yet.');
    console.log(resendLine({ ...carried, confirm: true }));
    console.log(
      'If that reports possible duplicate, "confirm":true alone creates NOTHING — next send needs "duplicateAction":"create" (or "merge"/"link" + "duplicateTarget").',
    );
    return 0;
  }

  // Duplication check. Title-string matching alone misses same-fact tasks worded completely
  // differently (a real miss this session: "Close ArkType migration GATES 3 and 4" vs "GATE 3 of
  // the ArkType migration is NOT closed" share almost no title text but scored 0.88 cosine
  // similarity) — so the GATING check is semantic (embedding search over ALL states, the same
  // mechanism `search` uses), not the title check. The title check stays as a cheap, independent
  // catch for near-identical titles (kept, not removed) but is merged into the same candidate list
  // rather than gating on its own. `duplicateAction:"create"` (or `"merge"`/`"link"` with a
  // `duplicateTarget`) is the per-call way through — it is what the block below tells the caller to
  // send back, so it has to be what the report branch honours. `ignoreDuplicates:true` is the
  // separate coarse bypass: it skips the whole check before any candidate is looked up.
  // (`checkDuplicates:false` still turns the check off for callers that never want it at all.)
  if (state.ignoreDuplicates !== true && state.checkDuplicates !== false) {
    const askText = state.ask!;
    const titleDuplicates = await findPotentialDuplicates(db, askText, 5);
    const semanticResults = await searchTasks(db, askText, 5);
    const candidates = new Map<string, DuplicateCandidate>();
    for (const dup of titleDuplicates) {
      candidates.set(dup.id.toString(), { id: dup.id, title: dup.title, state: dup.state });
    }
    for (const r of semanticResults) {
      // A seeded/never-embedded task (all-zero vector) yields cosine similarity NaN — a
      // comparison against NaN is always false, so an explicit finite check is required or a
      // zero-embedding task would silently pass the `< threshold` guard above it.
      if (!Number.isFinite(r.similarity) || r.similarity < SEMANTIC_DUPLICATE_THRESHOLD) continue;
      const key = r.task.id.toString();
      candidates.set(key, {
        id: r.task.id,
        title: r.task.title,
        state: r.task.state,
        similarity: r.similarity,
      });
    }

    if (candidates.size > 0 && !state.duplicateAction) {
      // Derived, like every other listing: a candidate that is a blocked parent must not offer
      // itself as a plain `[open]` merge target.
      // `DuplicateCandidate` is a trimmed projection (id/title/state), and the derivation needs
      // whole rows — so the slice is re-read by primary key, still only the handful being printed.
      const states = await effectiveStatesFor(
        db,
        await getTasksByIds(
          db,
          [...candidates.values()].map(c => c.id.toString()),
        ),
      );
      // `confirm` is echoed only if it ARRIVED — this gate is reachable both with and without it,
      // and the point of the echo is to show which of the two the caller actually sent.
      console.log(stepLine({ ...carried, ...(state.confirm ? { confirm: state.confirm } : {}) }));
      console.log('');
      console.log(
        '⚠ Possible duplicate(s) found (semantic search over open/in-progress/done/archived):',
      );
      for (const c of candidates.values()) {
        const scoreLabel =
          c.similarity !== undefined ? `similarity ${c.similarity.toFixed(2)}` : 'title match';
        console.log(
          `  ${shortId(c.id)}  [${states.get(c.id.toString()) ?? c.state}] "${orderText(c)}"  (${scoreLabel})`,
        );
      }
      console.log('');
      console.log('Choose one — do not create blind:');
      // SERIALISED, never interpolated. These three lines are meant to be pasted back verbatim,
      // and hand-built `${state.ask}` shipped the ask's own double quotes raw — one quote in the
      // ask and the whole suggestion stopped being JSON, so the caller had to rebuild the payload
      // by hand just to add `duplicateAction` (task 6vm2fomaklhx4zihsg57). The two non-"create"
      // lines used to abbreviate the shared fields to `...same fields...`, which is not JSON at
      // all under any ask; they are spelled out for the same reason.
      const suggest = { ...carried, type: state.type ?? 'task', confirm: true };
      for (const [label, action] of [
        ['Create fresh:   ', 'create'],
        ['Merge into one: ', 'merge'],
        ['Link as related:', 'link'],
      ] as const) {
        console.log(
          `  ${label} ${JSON.stringify({
            ...suggest,
            duplicateAction: action,
            ...(action === 'create' ? {} : { duplicateTarget: '<short-id above>' }),
          })}`,
        );
      }
      return 0;
    }

    if (state.duplicateAction === 'merge') {
      if (!state.duplicateTarget) {
        return promptError(
          carried,
          '"duplicateAction":"merge" needs "duplicateTarget":"<short-id>".',
          'Pick one of ids listed as duplicate candidate.',
          '{"help":"capture"} = free-form task creation.',
        );
      }
      const target = await findTaskByShortId(
        db,
        String(state.duplicateTarget).replace(/^task:/, ''),
      );
      if (!target) {
        return promptError(
          carried,
          `duplicateTarget "${state.duplicateTarget}" not found.`,
          'Check short id. Use {"page":"chain"} to browse.',
          '{"help":"capture"} = free-form task creation.',
        );
      }
      const note = noteBlock({
        text: `Merged capture ask: ${askText}${state.constraints ? ` (constraints: ${state.constraints})` : ''}`,
      });
      const mergedNotes = target.dx_notes ? `${target.dx_notes}\n${note}` : note;
      const fields: Partial<TaskRecord> = { dx_notes: mergedNotes };
      if (target.state === 'done' || target.state === 'archived') fields.state = 'open';
      await updateTaskFields(db, target.id, fields);
      console.log(
        clampVerdict(
          `✓ merged into ${shortId(target.id)} "${orderText(target)}" — no new task created.`,
        ),
      );
      if (fields.state === 'open')
        console.log(`  Reopened ${shortId(target.id)} (was ${target.state}).`);
      printFollowUp(await linkFollowUp(db, target.id, origin));
      return captureTail(shortId(target.id), orderText(target));
    }

    // "link" still creates the new task (below) but the target must be valid BEFORE that create,
    // so a bad id fails cleanly instead of silently creating an unlinked duplicate anyway.
    if (state.duplicateAction === 'link') {
      if (!state.duplicateTarget) {
        return promptError(
          carried,
          '"duplicateAction":"link" needs "duplicateTarget":"<short-id>".',
          'Pick one of ids listed as duplicate candidate.',
          '{"help":"capture"} = free-form task creation.',
        );
      }
      const target = await findTaskByShortId(
        db,
        String(state.duplicateTarget).replace(/^task:/, ''),
      );
      if (!target) {
        return promptError(
          carried,
          `duplicateTarget "${state.duplicateTarget}" not found.`,
          'Check short id. Use {"page":"chain"} to browse.',
          '{"help":"capture"} = free-form task creation.',
        );
      }
    }
  }

  // Idempotency, in front of the insert and after every duplicate-gate branch: an identical
  // re-send lands on the row that already exists instead of filing a twin. It has to be HERE and
  // not inside the gate, because the gate is bypassable by design (`duplicateAction`,
  // `ignoreDuplicates`) and the bypasses are exactly what the re-sending caller carries.
  const capExisting = await findTaskByExactAsk(db, {
    title: state.ask!,
    summary: state.summary!,
    ...(state.verify !== undefined ? { verify: String(state.verify) } : {}),
  });
  if (capExisting) {
    console.log(clampVerdict(`✓ ${shortId(capExisting.id)} "${orderText(capExisting)}"`));
    console.log(
      '  Already filed — identical ask, verify and summary. Nothing was created this time.',
    );
    printFollowUp(await linkFollowUp(db, capExisting.id, origin));
    return captureTail(shortId(capExisting.id), orderText(capExisting));
  }

  const capFilesRefused = filesOutsideRootRefusal(carried, state.files);
  if (capFilesRefused !== undefined) return capFilesRefused;

  const capTags = normalizeList(state.tags);
  const capTagsRefused = await newTaskTagRefused(
    db,
    carried,
    capTags,
    '{"help":"capture"} = free-form task creation.',
  );
  if (capTagsRefused !== undefined) return capTagsRefused;
  const capBeforeTags = new Set((await tagFrequencies(db)).keys());
  const created = await insertTask(db, {
    title: state.ask!,
    summary: state.summary!,
    verify: state.verify,
    state: TYPE_TO_STATE[state.type ?? 'task'],
    tags: capTags,
    files: normalizeFiles(stepProjectRoot(), state.files ?? []),
    ...(state.constraints
      ? { dx_notes: noteBlock({ text: `Constraints: ${state.constraints}` }) }
      : {}),
    // A follow-up spawned by a live task is its subtask. One filed after the origin finished stays
    // a root: as a child it would reopen work the user already accepted (`insertTask` reopens a
    // done parent).
    ...(origin && origin.state !== 'done' && origin.state !== 'archived'
      ? { parent: origin.id }
      : {}),
    ...(findingOf ? { parent: findingOf.id, finding: true } : {}),
  });
  await describeTags(db, state.tagDescriptions ?? {});
  if (state.duplicateAction === 'link' && state.duplicateTarget) {
    const target = await findTaskByShortId(db, String(state.duplicateTarget).replace(/^task:/, ''));
    if (target) await addRelated(db, created.id, target.id);
  }
  const followUpLine = [
    await linkFollowUp(db, created.id, origin),
    created.parent && origin
      ? `  Filed as subtask of ${shortId(origin.id)}. Its own work done, it completes with "subtreeOwned": false.`
      : undefined,
    findingOf
      ? `  Filed as finding of ${shortId(findingOf.id)}, served before its other subtasks. Its own work done, it completes with "subtreeOwned": false.`
      : undefined,
  ]
    .filter(Boolean)
    .join('\n');
  const capPropMatches = await offerTagPropagation(db, capTags, capBeforeTags);
  if (capPropMatches.length > 0) {
    console.log(clampVerdict(`✓ ${shortId(created.id)} "${orderText(created)}"`));
    if (state.duplicateAction === 'link' && state.duplicateTarget) {
      console.log(`  Linked as related to ${state.duplicateTarget}.`);
    }
    printFollowUp(followUpLine);
    console.log('');
    showRetagPage(capPropMatches);
    // Deliberately AFTER `showRetagPage` and immediately before the receipt it explains, which is
    // `captureTail`'s rule (see its comment): the STEP line sits with the `✓ filed …` line it
    // belongs to. This branch returns 0 without reaching `captureTail`, so before
    // 4gqm89stvrjnz2wbu0jq the only STEP line a propagating capture printed was `showRetagPage`'s
    // `retag` one — `pageOutput(stdout,'capture')` THREW on a capture that had filed a task.
    // Printing it before `showRetagPage` instead would leave `capture`'s slice holding nothing but
    // the bare id line while the `retag` slice swallowed the filed receipt, and would make
    // `lastStepState()` report `retag` — a page this run never entered.
    console.log(stepLine({ page: 'capture', task: shortId(created.id) }));
    console.log(
      clampVerdict(
        `✓ filed ${shortId(created.id)} "${orderText(created)}" — nothing else changed.`,
      ),
    );
    return 0;
  }
  console.log(clampVerdict(`✓ ${shortId(created.id)} "${orderText(created)}"`));
  if (state.duplicateAction === 'link' && state.duplicateTarget) {
    console.log(`  Linked as related to ${state.duplicateTarget}.`);
  }
  printFollowUp(followUpLine);
  return captureTail(shortId(created.id), orderText(created));
}

/** `start` — mark a task in-progress (default: the recommended next leaf). */
/**
 * The started task is DELEGATED, never done in this thread: one task = one fresh subagent, one at
 * a time. The main thread only drives the step protocol, so its context stays cheap — that is the
 * whole point of the rule. The brief repeats the task id, title and done-when inline because a
 * subagent gets only the prompt it is handed, not this page's scrollback.
 */
/** The acceptance criteria the task was triaged for — what the USER's message actually demanded.
 * Printed inside the dispatch brief, because that brief IS the whole contract a fresh subagent
 * gets: it has no access to the triage board those ACs came from and no prior conversation. */
function acceptanceCriteria(task: TaskRecord, indent = '    '): string[] {
  const acs = task.acs ?? [];
  if (acs.length === 0) return [];
  // Gaps a VALIDATE pass recorded when it sent this task back (`{"page":"reject"}`) are printed
  // UNDER the criterion each one is against, not as a separate block: this brief is the whole
  // contract a fresh worker gets, and "what is still missing from AC 3" is only actionable beside
  // AC 3. A task nobody sent back has none and the brief reads exactly as it did before.
  const gaps = task.ac_gaps ?? [];
  // NUMBERED, not bulleted: these are the entries `complete` takes an `acChecks` entry per, so the
  // index is part of the contract and hand-counting a bullet list is how it got mis-sent.
  return [
    `${indent}Acceptance criteria (${acs.length}):`,
    ...acs.flatMap((ac, i) => [
      `${indent}  ${i + 1}. ${ac}`,
      ...gaps
        .filter(g => g.ac === i + 1)
        .map(g => `${indent}     ✗ STILL MISSING (validation): ${g.gap}`),
    ]),
  ];
}

/**
 * THE WORK LOG, BOUNDED — the one renderer every BRIEF page uses (`start`, `work`, `show`).
 *
 * The log used to be dumped whole on all three. It is append-only and unbounded, so a long-running
 * task's brief grows without limit: measured 2026-09-22 on `task:mycrl1e7zepxze9e7ggz`, 44 entries
 * rendered a 72,828-byte `start` page whose ask did not begin until byte 35,116. Every caller that
 * hands an agent a size-capped preview instead of the whole of stdout therefore delivered a page
 * with no title, no done-when and no criteria on it — and two consecutive workers read that as an
 * empty task and spent their whole turn budget writing plans (notes dx7ec038 / dx3da125).
 *
 * So the brief pages show the TAIL — the entries a resume actually continues from — inside a hard
 * character budget, and say out loud when there is more. `{"page":"progress","task":"<id>"}` with
 * no "text" still prints the log entire and is the named move; that page carries nothing else, so
 * the log is the head of it and survives a preview that the brief could not.
 *
 * Nothing is CLAMPED here, only withheld: a half-printed entry reads as a complete one, and the
 * validator judges these words.
 */
const WORK_LOG_WINDOW = 8;
const WORK_LOG_BUDGET = 4_000;

/** Per-row cap for linked shared-context text in a worker brief; the `context` page has the rest. */
const LINKED_CONTEXT_ROW_CAP = 800;

/**
 * Text of every shared-context row linked to the task, for the start/work brief. A bare
 * `[+N ctx]` count was measured to go unread — the rows exist to brief exactly this worker.
 */
async function linkedContextLines(db: Surreal, task: TaskRecord, sid: string): Promise<string[]> {
  const entries = await getContexts(db, task.context_refs ?? []);
  if (entries.length === 0) return [];
  const lines = [`Linked shared context: ${entries.length} row(s)`];
  let clipped = false;
  for (const e of entries) {
    const text = e.text.trim();
    const shown =
      text.length > LINKED_CONTEXT_ROW_CAP ? `${text.slice(0, LINKED_CONTEXT_ROW_CAP)}…` : text;
    if (shown !== text) clipped = true;
    lines.push(`  [${shortId(e.id)}] ${shown.replace(/\n/g, '\n    ')}`);
  }
  if (clipped)
    lines.push(
      `  Row(s) cut at ${LINKED_CONTEXT_ROW_CAP} chars — full text: {"page":"context","task":"${sid}"}`,
    );
  return lines;
}

function workLogLines(task: TaskRecord, sid: string): string[] {
  const { kept: log, hidden } = usefulLog(task.work_log ?? []);
  if (log.length === 0) return [];
  const shown: string[] = [];
  let budget = WORK_LOG_BUDGET;
  for (const entry of log.slice(-WORK_LOG_WINDOW).reverse()) {
    if (shown.length > 0 && entry.length > budget) break;
    budget -= entry.length;
    shown.unshift(entry);
  }
  const withheld = log.length - shown.length;
  return [
    `Work log (${log.length} entr${log.length === 1 ? 'y' : 'ies'} — real, not reconstructed)` +
      (withheld === 0
        ? ', oldest first:'
        : ` — showing LAST ${shown.length}. Other ${withheld} ` +
          `${withheld === 1 ? 'is' : 'are'} NOT on this page: read log entire with ` +
          `{"page":"progress","task":"${sid}"} (no "text" — it prints and changes nothing):`),
    ...shown.map(entry => `  ${entry}`),
    ...(hidden > 0 ? [`  ${hiddenLogLine(hidden)}`] : []),
  ];
}

/**
 * The explicit answer to "this task's ask did not render", printed in place of the ask block.
 *
 * A worker handed a page with no ask on it cannot tell that from a task that genuinely holds
 * nothing, and its only visible failure mode is looking lazy — it writes a plan, because a plan is
 * the one thing an agent can produce without knowing what was asked. That is exactly what the two
 * runs on `task:mycrl1e7zepxze9e7ggz` did. Silence is what made it unreadable; so the page says it
 * in as many words and names ONE move.
 */
function isUnreadableAsk(task: TaskRecord): boolean {
  return (
    orderText(task).trim() === '' &&
    (task.verify ?? '').trim() === '' &&
    (task.acs ?? []).every(a => a.trim() === '')
  );
}

function unreadableAskRefusal(sid: string, echo: Record<string, unknown>): number {
  return promptError(
    echo,
    `${sid} HAS NO READABLE ASK — its title, done-when and acceptance criteria are all empty in tracker, so this page has nothing to hand you.`,
    'Do not start it and do not invent one: plan written against empty ask is failure this ' +
      `message exists to replace. Hand it back — {"page":"question","task":"${sid}","ask":"<what is this task meant to accomplish?>"} — which parks it on user and ends your run.`,
    '{"help":"question"} = park decision user has to make.',
  );
}

/**
 * THE ASK, FIRST — title, done-when and numbered criteria, printed before ancestry, linked
 * messages, prior notes or the work log.
 *
 * ORDER IS THE FIX. `start` used to reach the contract only at the very end, inside
 * `subagentDispatchBlock`, behind every unbounded section on the page; `work` printed the criteria
 * behind the work log. Whatever a caller truncates, it truncates the TAIL — so the three fields
 * without which a worker cannot act now sit where no truncation can reach them, and the page can
 * grow again without ever costing the ask.
 *
 * It repeats a few lines the dispatch block below prints again with their payload templates. That
 * duplication IS the property: the brief lower down is what a worker composes `complete` from, and
 * this block is what guarantees it knows what it was asked even if the brief never arrives.
 */
function askFirstLines(sid: string, task: TaskRecord): string[] {
  const ask = orderText(task).trim();
  const verify = task.verify?.trim() ?? '';
  return [
    `ASK — ${sid}: ${ask === '' ? '(no title recorded)' : ask}`,
    ...fullBodyLines(task, '  '),
    `  done-when: ${verify === '' ? '(none recorded — set one before you build)' : verify}`,
    ...acceptanceCriteria(task, '  '),
    '',
  ];
}

/**
 * MERGE CHECK — the pairs overlap detection nominated for this task, and the two commands that
 * settle one. Printed in the dispatch brief and on the work page, beside the acceptance criteria,
 * because this brief IS the whole contract a fresh worker gets.
 *
 * The decision is the WORKER's (user ruling, 2026-09-15: "you better check yourself the both
 * tickets and decide"). It used to be parked as an embedded question instead, which made the task
 * non-actionable and left the USER as the only possible reader — six tasks stopped dead that way
 * on 2026-09-21. Nothing here asks the user anything; a worker that has read both tickets and
 * genuinely cannot tell still has `{"page":"question"}`, and that escalation is the only path to
 * them.
 *
 * Both commands are spelled out in full, and the read-both-first instruction comes before either:
 * the similarity number says the WORDING is close, which on this tracker happens to ~2 unrelated
 * tasks per check by chance alone (see `MERGE_CANDIDATE_THRESHOLD`). It is a reason to look, never
 * a reason to merge.
 */
function mergeCheckLines(sid: string, task: TaskRecord, indent = '    '): string[] {
  const open = openMergeCandidates(task);
  if (open.length === 0) return [];
  return [
    `${indent}MERGE CHECK (${open.length}) — YOURS to settle, before work. Read BOTH tickets first:`,
    ...open.flatMap(c => [
      `${indent}  ${c.other} — wording ${c.similarity.toFixed(2)} close to this one. Read it: {"page":"show","task":"${c.other}"}`,
      `${indent}     same job  → {"page":"merge","task":"${c.other}","to":"${sid}","confirm":true} (folds ${c.other} into ${sid})`,
      `${indent}     separate  → {"page":"merge","task":"${sid}","to":"${c.other}","separate":true,"why":"<what makes them different>"}`,
    ]),
    `${indent}  Close score means WORDING is close — nothing more. Decide from tickets.`,
  ];
}

/**
 * Every ancestor of a loaded context, NEAREST first (parent, grandparent, …). The one walk of the
 * parent chain in this file: six pages render an ancestry block and each used to carry its own
 * copy of this loop, so they drifted. Formatting still belongs to the pages — they genuinely
 * differ (see `ancestryLines` and `split`'s labelled two-level block) — but the traversal does
 * not, and a fix to it has to land on all six at once.
 */
function ancestors(context: null | RecursiveContext | undefined): RecursiveContext[] {
  const chain: RecursiveContext[] = [];
  let curr = context;
  while (curr?.parent) {
    chain.push(curr.parent);
    curr = curr.parent;
  }
  return chain;
}

/** The `  ↑ <id> "<title>"` ancestry block, ROOT first — five pages print exactly this. `start`
 * alone also names how many user messages each ancestor carries (`messageCount`), because it is
 * the page that briefs a fresh subagent on where to go read them. */
function ancestryLines(
  context: null | RecursiveContext | undefined,
  options: { messageCount?: boolean } = {},
): string[] {
  const rows = ancestors(context)
    .map(a => {
      const count = a.linkedMessageIds?.length ?? 0;
      const suffix = options.messageCount && count > 0 ? ` [${count} msg]` : '';
      return `  ↑ ${shortId(a.task.id)} "${orderText(a.task)}"${suffix}`;
    })
    .reverse();
  // Headed like the `Subtasks: N` block, so a parent reads as plainly as a child does.
  return rows.length === 0 ? [] : [`Parents: ${rows.length} (root first)`, ...rows];
}

/**
 * The dispatch brief's INHERITED block: a subtask carries neither ACs nor a linked message of its
 * own — both live on the ancestor the user's message was extracted into. The ACs print in full;
 * the message prints as one line naming the call that reads it.
 *
 * NEAREST-owner, not immediate-parent: extraction can sit any number of levels up (a 4-deep chain
 * is ordinary here), and immediate-parent-only would leave the deep worker exactly as blind.
 * ONE owner each, and they are looked up independently, because ACs and messages can be split
 * across the chain; printing every ancestor's would bury the page it is meant to inform.
 *
 * The provenance label is load-bearing, not decoration. Foreign ACs on a start page are the smoke
 * that has caught mis-routed briefs more than once, so inherited criteria have to stay obviously
 * foreign: each sub-block names the owning ancestor and denies ownership outright.
 */
async function ancestryInheritedLines(
  db: Surreal,
  context: null | RecursiveContext | undefined,
): Promise<string[]> {
  const chain = ancestors(context); // nearest first — the one walk in this file
  const acOwner = chain.find(a => (a.task.acs ?? []).length > 0);
  const msgOwner = chain.find(a => (a.linkedMessageIds ?? []).length > 0);
  const lines: string[] = [];
  if (acOwner) {
    lines.push(
      `    INHERITED from ancestor ${shortId(acOwner.task.id)} "${orderText(acOwner.task)}" — its acceptance criteria, NOT this task's own:`,
      ...acceptanceCriteria(acOwner.task, '      '),
    );
  }
  if (msgOwner) {
    // A POINTER, never the text. Triage already extracted what this task needs into its own body,
    // and the verbatim message was most of a start page (73KB of 81KB on one audited run), re-read
    // every turn. User ruling: not part of the context, fetchable when a worker wants to check.
    const [oldest] = await getMessagesForTask(db, msgOwner.task.id);
    if (oldest)
      lines.push(
        `    Ancestor ${shortId(msgOwner.task.id)} was extracted from user message msg:${shortId(oldest.id)} — read it only to check something: {"page":"chain","message":"msg:${shortId(oldest.id)}","depth":0}`,
      );
  }
  return lines;
}

/** Brief line for the questions already resolved: ONE pointer, never the text. Every caller is on
 * the `start` page, whose Questions block already prints each one (compact), so restating them
 * here printed every ask and answer twice — ~65KB of a 75KB page on an 11-question task
 * (dy1azeli5eu79dvz05cu). Empty when the task has none. */
function answeredDecisions(task: TaskRecord): string[] {
  const answered = (task.questions ?? []).filter(q => !isUnresolved(q));
  if (answered.length === 0) return [];
  return [
    `    decisions: ${answered.length} resolved question(s) (${answered.map(q => q.id).join(', ')}) — one line each in Questions block above; full text: {"page":"show","task":"${shortId(task.id)}"}`,
  ];
}

/**
 * The worker contract: what the task IS, what done means, and the criteria it is judged by. The
 * ONE renderer for it — the dispatch brief and `start`'s quality gate both print these lines, and
 * a second copy is exactly the drift `ancestryLines` was just consolidated to remove.
 *
 * The `task:` line renders `orderText`, not the raw title: a title here is the whole FILING, so
 * both renders printed a multi-paragraph wall one line under an already-clamped `✓ started`
 * receipt. `clampVerdict` would be wrong — it trims, and this block's four-space indent is what
 * makes it a block, the same reason the ancestry rows take `orderText`.
 */
/**
 * The named route to the WHOLE filing, printed only where the clamp actually hid some of it.
 *
 * Every brief header renders `orderText(task)` — first line, `summary` preferred, elided at 100 —
 * and on this tracker a title IS the filing: multi-paragraph asks are the norm. Five clamping
 * families put those walls out of the renders on purpose, and the cost showed up immediately: a
 * fresh worker reads a 100-character summary with no NAMED way to reach the rest, and
 * {"page":"revise"} (which echoes the body in order to REWRITE it) was the only page a worker
 * could find. {"page":"show"} already prints the body in full, unclamped, and writes nothing —
 * it just was not pointed at from anywhere a worker lands. So: point at it, do not re-print the
 * wall the clamp series removed.
 *
 * Silent when `orderText` returned the title intact — there is nothing more to read then, and an
 * unconditional line would be noise on every short task.
 */
function fullBodyReadLine(sid: string, task: TaskRecord, indent = '    '): string[] {
  if (orderText(task) === task.title) return [];
  return [
    `${indent}read ask IN FULL: {"page":"show","task":"${sid}"} — task title quoted above is one clamped line of longer filing; show prints whole body and changes nothing.`,
  ];
}

/**
 * The WHOLE filing, printed on `start` under the clamped ASK line. Pointing at `show` instead
 * (`fullBodyReadLine`) sent workers to `show` on their own task 57 times in one audited 10h —
 * a round-trip per start for text the page already had. Silent when the title is unclamped.
 */
function fullBodyLines(task: TaskRecord, indent: string): string[] {
  if (orderText(task) === task.title) return [];
  return [`${indent}body:`, ...task.title.split('\n').map(line => `${indent}  ${line}`)];
}

function taskContractLines(sid: string, task: TaskRecord, inherited: string[] = []): string[] {
  return [
    `    task:      ${sid} "${orderText(task)}"`,
    `    done-when: ${task.verify ?? '(none — set one before dispatching)'}`,
    ...acceptanceCriteria(task),
    // BEFORE the inherited block and the answered decisions: settling a nomination can mean this
    // task is about to stop existing, and that is worth knowing before reading its contract.
    ...mergeCheckLines(sid, task),
    // AFTER the task's own criteria, never before: what the subagent owns leads, what it merely
    // inherits follows behind its provenance label.
    ...inherited,
    // An answered question is a decision the user already made about THIS task. The dispatcher
    // sees it in the questions block above, but the subagent only ever reads this brief — so the
    // answer is restated here or it dies with the dispatcher's context.
    ...answeredDecisions(task),
  ];
}

/**
 * The directory a recorded `check` is EXECUTED in — the very `findProjectRoot()` that
 * `runComplete` hands to `runCheck`, so the echo and the execution can never disagree. It is the
 * project ROOT, never the task's app directory, and nothing used to say so: an app-relative
 * `vp-test --run app/features/.../x.test.ts` came back "No test files found" (the root faketest
 * config excludes the app), which reads as a wrong PATH rather than a wrong directory, and cost
 * three complete round-trips before anyone prefixed a `cd`. Resolved, never hardcoded — the root
 * moves with the project (and GUIDE_PROJECT_ROOT), so a literal path would be a lie elsewhere.
 * Falls back to the cwd rather than throwing: an echo must never be what fails a page.
 */
function checkCwd(): string {
  try {
    return findProjectRoot();
  } catch {
    return process.cwd();
  }
}

/** The one sentence that states it, so all three places (help topic, DISPATCH template, failed
 * check refusal) cannot drift apart. */
function checkCwdNote(): string {
  return (
    `checks run in ${checkCwd()} — PROJECT ROOT, not task's app directory ` +
    '(or in file-for-file copy of it, which tracker makes so that nobody editing real ' +
    'tree can turn your check red; path relative to root works in both). ' +
    'Copy holds only files the VCS tracks or would track: NO build output (`dist/`) and nothing ' +
    'gitignored, so check that runs built bundle fails there with MODULE_NOT_FOUND. ' +
    'Check that needs another directory must carry it: prefix `cd <absolute dir> && ` — an ' +
    'absolute path pins check to real tree, which is exactly right when it needs one.'
  );
}

/** Substituted into HELP_TOPICS at print time — the topics are static strings, the root is not. */
const CHECK_CWD_TOKEN = '{{checkCwd}}';

/**
 * The completion payload this brief hands the worker — the SAME shape `complete` accepts, with one
 * `acChecks` entry per criterion already laid out and numbered.
 *
 * It used to quote `evidence` + `check` alone. That payload is REFUSED: `runComplete`'s per-AC gate
 * answers it with "is not verified: no \"checked\"" and then teaches the real entry shape, so every
 * worker paid one full round-trip (and one re-composition of a long evidence string) to learn that
 * the brief it was handed omitted `acChecks` entirely — and that `evidence` is prose, never a
 * per-AC field name. The count comes from `taskCriteria`, the one definition the gate indexes with,
 * so the entries printed here and the entries demanded there cannot drift.
 */
function completionPayloadLine(sid: string, task: TaskRecord): string {
  const entries = taskCriteria(task)
    .map(
      (_, i) =>
        `{"ac":${i + 1},"checked":"<command run / file+lines read>","result":"<what it showed>"}`,
    )
    .join(',');
  return `{"page":"complete","task":"${sid}","evidence":"<what it verified>","check":"<cmd>","acChecks":[${entries}]}`;
}

/**
 * The lane role this process was started as, or undefined for anything else. Set by the extension
 * (`agent-runtime.ts`) on the workers it spawns, and by nothing else — so it is the one honest
 * answer to "am I a harness lane worker, or the user's own session?".
 */
function harnessRole(): string | undefined {
  // oxlint-disable-next-line typescript/prefer-nullish-coalescing -- `||` is the point here: an EMPTY string (or 0) falls back too, which `??` would keep.
  return process.env.HARNESS_WORKER || undefined;
}

/**
 * The validate lane's hard stop at every door that would hand it work.
 *
 * A validate worker is spawned to answer ONE question about ONE task: is the thing its builder
 * called finished actually finished? It has no backlog and no lane of its own to drain. But every
 * "what's next" surface in this file — the router, a task-less `start`, the line `complete` prints
 * after a verdict — answers the same way for everybody, and a worker reads its own tool output as
 * instruction. Measured 2026-09-16 from the transcripts: validate workers took 7 `Agent` dispatches
 * over 50 minutes running the TASK backlog ("Author RBAC design brief", "Implement versioned DB
 * schema application"…) off the back of exactly these lines, while the one task they were spawned
 * for sat in `validating` unchecked.
 *
 * So for this role the answer to "what's next" is: nothing, you are finished. Returns null for
 * every other reader, which keeps the pages unchanged for the task lane and for the user's session.
 */
function validateLaneStop(page: string): null | number {
  if (harnessRole() !== 'validate') return null;
  console.log(stepLine({ page }));
  console.log('');
  console.log('⚠ You are VALIDATE lane. There is no next task for you — this is not your pool.');
  console.log(
    "  You were spawned to check ONE task and return one verdict. Taking anything else on means task you were spawned for stays unchecked while you do another lane's work.",
  );
  console.log(
    '  Finish your verdict: {"page":"complete","task":"<the task you were given>","evidence":"<what YOU checked>",...} if it holds up, or {"page":"reject","task":"<id>","acGaps":[{"ac":N,"gap":"<what is STILL MISSING>"}]} if it does not — that records gaps and sends it back to worker.',
  );
  console.log('  Then STOP. Your run is over; parent spawns whoever works next.');
  return 0;
}

/**
 * WHO does the work this page just handed over — and it is not the same answer in both trees.
 *
 * The plugin's reader is the USER'S OWN session. There, dispatching to a fresh subagent is the
 * whole point: the parent is a long conversation that must not fill with one task's implementation
 * detail, and "one task, one subagent" is what keeps it clean.
 *
 * A HARNESS LANE WORKER is the opposite case, and telling it the same thing was measurably wrong.
 * It is ALREADY a fresh process spawned for exactly this one task and thrown away after — so the
 * subagent is a second empty context inside a context that was already empty, and it cost:
 *
 *  - all visibility. The harness watches the lane's own process; work done one level down emits
 *    nothing it can see. Two lanes sat at "working" for 25 minutes with no progress for this
 *    reason alone, while their subagents did the actual work.
 *  - real time. Measured nested runs, 2026-09-16: 7-10 minutes each, spent on a hop that moves the
 *    same brief from one empty context to another.
 *  - the record. A subagent's reasoning lives in a transcript nobody reads and dies with it. The
 *    same work done as a CHILD TASK leaves rows, a work log and per-AC checks behind.
 *
 * So where it WOULD have spawned subagents, the worker EXTENDS: it files the pieces as child tasks
 * and hands its own task back to the pool. That is the same shape the subagents had, run through
 * the tracker instead of under it — `dfsLeaf` serves children before their parent and re-serves the
 * parent only once every child is done, so the children run one at a time and the parent comes back
 * to gather the results. It may file another round then, and another, before finishing what only it
 * can do (user ruling 2026-09-17).
 *
 * `extend`, NOT `split`: split is for one request that turned out to be several asks — the ask is
 * distributed to the new tasks and the original stops being the work. Here the parent is very much
 * still the work; it just needs pieces done first.
 */
/** The two lines the complete refusal and a parent's lane brief print. Without them a parent
 * that kept its job after extend/split reads as free to do the children's work itself and then
 * close with `"subtreeOwned": false`. */
const CHILD_SCOPE_LINE = 'Child scope is done ONLY in the child — never in this parent.';
const SUBTREE_OWNED_LINE =
  '"subtreeOwned": false is ONLY for follow-up work this task will NOT perform — never for scope its children own.';
/** Printed before the completion payload: the worker judges each criterion itself first, and an
 * unmet one becomes a subtask instead of a forced `complete`. */
const AC_SELF_REVIEW_LINE =
  'BEFORE complete: review each criterion against your work, decide met or not. Unmet ones → do them now, or file ONE subtask for all unmet ones ({"page":"extend"}); too big for one go → {"page":"split"}. Never force complete over unmet criterion.';

function subagentDispatchBlock(
  sid: string,
  task: TaskRecord,
  inherited: string[] = [],
  hasChildren = false,
): string {
  if (harnessRole())
    return [
      '',
      // The no-subagents rule with its extend/split calls, and the progress rule, are in the lane's
      // system prompt (`noSubagentsRule` in harness.ts); title, done-when and criteria are in ASK at
      // the top of this page. Repeating them here was 29.8% of each start page, measured 2026-10-24
      // (task k78fldl362tpw52jqew5). The child-scope lines stay for a task that has children.
      ...(hasChildren ? [`  ${CHILD_SCOPE_LINE}`, `  ${SUBTREE_OWNED_LINE}`] : []),
      ...mergeCheckLines(sid, task),
      ...inherited,
      ...answeredDecisions(task),
      ...((task.acs ?? []).length > 0 ? [AC_SELF_REVIEW_LINE] : []),
      '▶ When YOUR OWN work is verified, record YOUR evidence:',
      `    ${completionPayloadLine(sid, task)}`,
      '    one acChecks entry per criterion — "checked" is what you actually ran/read, "result" is what it showed.',
      // Where checks run is in the system prompt when it carries the lane-rules page.
      ...(laneRulesInPrompt('task') ? [] : [`    ${checkCwdNote()}`]),
    ].join('\n');
  return [
    '',
    '▶ DISPATCH: hand this task to FRESH SUBAGENT — one task, one subagent, one at a time.',
    '  Do NOT implement it in this thread. Brief it with:',
    ...taskContractLines(sid, task, inherited),
    '    context:   acceptance criteria, answered decisions and linked user messages above, plus ancestry, subtasks and prior notes',
    '  When it reports back, record ITS evidence here:',
    `    ${completionPayloadLine(sid, task)}`,
    '    one acChecks entry per criterion — "checked" is what you actually ran/read, "result" is what it showed.',
    `    ${checkCwdNote()}`,
  ].join('\n');
}

/**
 * The claim ban, asked ONCE for every page that can put a task IN PROGRESS — `start`, `state`
 * ("to":"in-progress") and `interrupt`. Returns a refusal's exit code, or null when the claim may
 * proceed. Each of those pages used to answer this for itself (or, for two of them, not at all),
 * which is the drift this exists to stop: `start`'s refusal is worth nothing while it is one
 * {"page":"state","to":"in-progress"} away from being walked around.
 *
 * Two halves, neither visible to a flat per-row read:
 *  - the task's OWN unmet `blocked_by`. Blockedness is pure array membership, and `selectionView`
 *    never records a pruning task as its own culprit, so this half was missing everywhere:
 *    `start` on a directly-blocked task printed `✓ started` (measured 2026-08-30).
 *  - a parked or blocked ANCESTOR — the subtree the router prunes whole. Asked of `selectionView`,
 *    the ROUTER's own view, so these pages and `next` cannot drift into two selection rules
 *    (measured on yskkwb7nva2nhmwyemfy under 5qfis16aiprz7osfa541 — task 3gm3s1vrdo4jwk0e6cv2).
 *
 * NOT the own-question refusal: every caller sends `parkedRefusal` first, which says more. And
 * only a CLAIM is judged — re-sending on the task already in progress is a resume, and stranding
 * a worker outside its own page fixes nothing.
 */
async function claimRefusal(
  db: Surreal,
  task: TaskRecord,
  echo: Record<string, unknown>,
): Promise<null | number> {
  if (task.state === 'in_progress') return null;
  const sid = shortId(task.id);
  // ONE task's worth of rows: its ancestor chain (the ancestor being looked for is on it, by
  // definition) and the blockers it points at (they carry the titles the refusal names). This
  // used to be `SELECT * FROM task` for a question about a single row.
  const { byId, prunedBy, unreachable } = await selectionViewFor(db, [task]);
  // State-aware: an edge pointing at a finished blocker holds nothing, so it must not refuse a
  // claim the router would happily serve.
  if (isBlocked(task, byId)) {
    const blockers = openBlockers(task, byId).map(ref => {
      const row = byId.get(ref.toString());
      return row ? `${shortId(row.id)} "${orderText(row)}"` : shortId(ref);
    });
    return promptError(
      echo,
      `${sid} is waiting on unfinished work: ${blockers.join(', ')} — it is out of selection until that lands.`,
      `Finish what it waits on first, or lift wait: {"page":"depends","task":"${sid}","clear":true}. Then re-send.`,
      '{"help":"depends"} = declare what task waits on.',
    );
  }
  if (!unreachable.has(task.id.toString())) return null;
  const culpritKey = prunedBy.get(task.id.toString());
  const culprit = culpritKey === undefined ? undefined : byId.get(culpritKey);
  // `culprit` is set for every unreachable id by construction; the fallback keeps a refusal
  // (never a claim) if that ever stops holding.
  const asid = culprit ? shortId(culprit.id) : '<ancestor>';
  const parkedAbove = culprit ? hasOpenQuestion(culprit) : false;
  return promptError(
    echo,
    `${sid} sits under ${asid}${culprit ? ` "${orderText(culprit)}"` : ''}, which is ${
      parkedAbove ? 'parked on unresolved question(s)' : 'waiting on unfinished work'
    } — that whole subtree is out of selection until it resolves.`,
    parkedAbove
      ? `Resolve it on ${asid} first: if recorded evidence or code already determines it, {"page":"question","task":"${asid}","question":"<id shown on that task>","settled":"<what it determines>","evidence":"<what reader can check>"}; if it is genuinely user's call, {"page":"answer","task":"${asid}","question":"<id>","answer":"<their words>"}. Then re-send this.`
      : `Finish what ${asid} waits on first, or lift wait: {"page":"depends","task":"${asid}","clear":true}. Then re-send this.`,
    parkedAbove
      ? '{"help":"question"} = settle evidence-determined question · {"help":"answer"} = record user\'s own answer.'
      : '{"help":"depends"} = declare what task waits on.',
  );
}

/**
 * The precedence ban, asked ONCE by both pages that can claim an OPEN task by name — `start` and
 * `state` ("to":"in-progress"). Returns a refusal's exit code, or null when the claim may proceed.
 * Sited beside `claimRefusal` and for the same reason: `start`'s refusal is worth nothing while it
 * is one {"page":"state","to":"in-progress"} away from being walked around, and two copies of one
 * rule drift (that is exactly how this half came to be missing on `state`).
 *
 * NOT folded into `claimRefusal`, and NOT to be given to `interrupt`: that page exists to preempt
 * the standing order for urgent work, so banning it on rank makes it a no-op. Urgency is no
 * exemption from a blocker or a parked question — neither of which it can satisfy — but it IS the
 * exemption from rank. `claimRefusal` is the part all three pages share; this is the part they
 * do not.
 *
 * Only an `open` task is judged: re-sending the claim on the task already in progress stays
 * idempotent, and dropping a lower-priority task mid-flight is `interrupt`'s job, not this rule's.
 */
async function precedenceRefusal(
  db: Surreal,
  task: TaskRecord,
  page: string,
  lane: Record<string, unknown>,
): Promise<null | number> {
  if (task.state !== 'open') return null;
  const outranked = await outrankingLeaf(db, task.id);
  if (!outranked) return null;
  const osid = shortId(outranked.id);
  const laneArg = typeof lane.role === 'string' ? `,"role":"${lane.role}"` : '';
  // The echo names the task the CALLER asked for, never `osid`. Every worker brief says to copy
  // the STEP line verbatim, so echoing the OUTRANKING task here silently re-targeted a worker
  // onto a second task it was never dispatched to — observed 2026-09-15, a worker briefed for
  // jt19978c7ddrw7ji82qk walked away holding kcuqddl50xvkwpxtawxa. The way to the other task is
  // the `Fix:` line below, which a reader decides to follow; the machine-readable echo is the
  // call that was made, exactly as it is on every other refusal on this page.
  return promptError(
    { page, task: shortId(task.id), ...lane },
    clampVerdict(
      `${shortId(task.id)} is outranked — ${osid} "${orderText(outranked)}" is prioritized work, and it is unfinished.`,
    ),
    `Start that instead: {"page":"start","task":"${osid}"${laneArg}}. If mark no longer applies, lift it: {"page":"prioritize","task":"<id>","clear":true}.`,
    '{"help":"prioritize"} = prioritized task and its whole subtree come before other work.',
  );
}

/**
 * How long a task may hold the one in-progress lane before another lane is allowed to take it.
 *
 * `started_at` is declared (db/schema.ts) as "start of the CURRENT in-progress run" — the liveness
 * stamp — but nothing ever read it to expire a holder, so a worker that died, was killed, or
 * simply returned without completing left its task `in_progress` FOREVER: every later `start` was
 * refused with "one task at a time" over a lane nobody was in, and the subagent stop gate handed
 * that leftover task to whichever worker returned next (measured three times on task
 * 9k83sgv4adfljkyezuta, notes dx87eee1 / dxdd6881 / dx1381b9).
 *
 * Thirty minutes, and NOT cross-checked against the live-agent sentinels in `.guide`
 * (`readLiveLane`): the lane asking to start is itself a `guide-worker` with a live sentinel of its
 * own, so "is a task worker running?" is always true at exactly the moment this question is asked
 * and the sentinels cannot tell the asker apart from the holder (subagents share the parent session
 * id, pid and environment). The clock is the only signal left that distinguishes them, and the
 * orchestrator runs one task worker at a time, so a SECOND lane asking for a lane held for half an
 * hour is already evidence the first one is gone.
 */
const HOLDER_LIVENESS_MS = 30 * 60 * 1000;

/** Longest a worker may go without a progress entry and still complete: the ~10 min of quiet after
 *  which the brief says a supervisor starts looking into the run (`src/extension/harness.ts`). */
const COMPLETE_SILENCE_MS = 10 * 60 * 1000;

/**
 * The holder's last sign of life: its own `start` stamp, or a later `progress` entry.
 *
 * NOT `started_at` alone. A worker is stopped for SILENCE, not for duration (the harness window is
 * `DEFAULT_WORKER_IDLE_MS` in src/extension/harness.ts), so a run that
 * keeps logging can legitimately hold a task for hours — and measuring from the claim would declare
 * the most productive runs dead mid-sentence, handing their task to a second worker. Entries older
 * than `started_at` belong to a PREVIOUS holder, so they never count towards this one.
 */
function lastHolderBeat(active: TaskRecord, startedAt: number): number {
  const last = active.work_log?.[active.work_log.length - 1];
  const stamped = last?.match(/^\[([^\]]+)\]/)?.[1];
  const beat = stamped ? Date.parse(stamped) : Number.NaN;
  return Number.isNaN(beat) ? startedAt : Math.max(startedAt, beat);
}

/** Has the in-progress lane been held past `HOLDER_LIVENESS_MS` with nothing to show for it? */
function holderIsStale(active: TaskRecord, now = Date.now()): boolean {
  // No stamp at all on an in_progress row breaks the schema's own invariant, so there is no run to
  // protect — treat it as abandoned rather than as an immortal holder.
  if (!active.started_at) return true;
  return now - lastHolderBeat(active, msOf(active.started_at)) >= HOLDER_LIVENESS_MS;
}

/**
 * Release a lane whose holder is gone, so the caller can take it. Returns true when it reaped.
 *
 * Deliberately LOUD: this is the tracker overruling a state a worker wrote, and a silent reap would
 * read as "the ban is flaky". `setTaskState(…, 'open')` clears `started_at` with the state, which is
 * what makes the next `start` a clean claim rather than a second holder on the same row.
 */
async function reapStaleHolder(db: Surreal, active: TaskRecord): Promise<boolean> {
  if (!holderIsStale(active)) return false;
  await setTaskState(db, active.id, 'open');
  console.log(
    clampVerdict(
      `⚠ ${shortId(active.id)} "${orderText(active)}" has been in-progress with no progress logged for over ${Math.round(
        HOLDER_LIVENESS_MS / 60000,
      )} minutes — its holder is gone, so lane was released and it is back to open.`,
    ),
  );
  return true;
}

async function runStart(db: Surreal, state: StepState): Promise<number> {
  // The lane rides in every echo this page prints: `start` is reached both by a worker's explicit
  // call and by the task lane's router (which starts the pick instead of recommending it), and a
  // dropped role would send the worker's next call back into the role-less serial contract.
  const lane = state.role ? { role: state.role } : {};
  let task: null | TaskRecord = null;
  if (state.task) {
    task = await findTaskByShortId(db, state.task.replace(/^task:/, ''));
    if (!task)
      return promptError(
        { page: 'start', ...lane },
        `task "${state.task}" not found.`,
        'Check short id. Omit "task" to start next open leaf.',
        '{"help":"start"} = begin work on task.',
      );
  } else {
    // A task-less `start` is "give me whatever is next" — the same handout the router makes, so it
    // gets the same refusal for the validate lane.
    const stop = validateLaneStop('start');
    if (stop !== null) return stop;
    task = await nextLeaf(db);
    if (!task)
      return promptError(
        { page: 'start', ...lane },
        'no open leaf to start.',
        'Capture one first: {"page":"capture"}.',
        '{"help":"start"} = begin work on task.',
      );
  }
  const sid = shortId(task.id);
  /**
   * READING, not claiming. A task in `validating` is one whose own worker has finished; the only
   * agent that opens it is the validator, and it opens it to READ — the brief, the ACs and the work
   * log are exactly what it has to check the artifact against.
   *
   * So this page must not do its usual job here. Claiming the row would flip it to `in_progress`,
   * which is wrong three times over: it un-finishes a task nobody is working, it makes the
   * validator's row the one "in progress" while the task lane is genuinely working a DIFFERENT
   * task, and (worse) the one-at-a-time guard below would simply refuse the validator outright
   * whenever the task lane had already moved on — which is the point of running the two lanes in
   * parallel at all. Every guard below is about taking work; none of them apply to looking at it.
   */
  const readOnly = task.state === 'validating';
  const userClosed = userClosedRefusal(task, { page: 'start', task: sid, ...lane });
  if (userClosed !== null) return userClosed;
  if (!readOnly) {
    // One at a time, enforced — not advised. Two in-progress tasks means two threads of work, which
    // is exactly what the user stops runs over; the way out is to finish the active one or to
    // `interrupt` (which pauses it in the same call), never to quietly open a second front.
    const active = await activeTask(db);
    // …unless the lane is held by nobody: a holder past its liveness window is reaped here rather
    // than standing in the way of the next worker forever (see `reapStaleHolder`).
    // A target already `in_progress` opens no second front: the task lane claims its pick before
    // the worker runs, and passes over a task another window's worker holds — refused here, that
    // worker could only interrupt the task it was sent to (yey570nhdgtlnqzrcet1).
    if (
      active &&
      shortId(active.id) !== sid &&
      task.state !== 'in_progress' &&
      !(await reapStaleHolder(db, active))
    ) {
      return promptError(
        { page: 'start', task: sid, ...lane },
        clampVerdict(
          `${shortId(active.id)} "${orderText(active)}" is already in-progress — one task at a time.`,
        ),
        `Finish it ({"page":"complete","task":"${shortId(active.id)}",...}) or set it aside: {"page":"interrupt","task":"${sid}"}.`,
        '{"help":"start"} = one task, one subagent, one at a time.',
      );
    }
    // Precedence binds the NAMED start too, not just the router's pick — otherwise the ban is one
    // `{"page":"start","task":"<other id>"}` away from being ignored, which is the drift the user
    // reported (msg km45k4d6pbzc95bjpazf). Asked of the SAME helper `state` asks, so the two pages
    // cannot answer one claim two ways.
    const outrankedBy = await precedenceRefusal(db, task, 'start', lane);
    if (outrankedBy !== null) return outrankedBy;
    if (hasOpenQuestion(task)) return parkedRefusal({ page: 'start', task: sid, ...lane }, sid);
    const unstartable = await claimRefusal(db, task, { page: 'start', task: sid, ...lane });
    if (unstartable !== null) return unstartable;
  }
  // BEFORE the done-when gate below, which answers the NARROWER question ("this task has no
  // verify") and would otherwise swallow the case where the whole ask is missing — handing a
  // worker a page that looks like an ordinary "set a done-when and start" prompt for a task that
  // holds nothing at all. See `unreadableAskRefusal`.
  if (isUnreadableAsk(task) && !state.verify)
    return unreadableAskRefusal(sid, { page: 'start', task: sid, ...lane });
  if (!task.verify && !state.verify) {
    console.log(stepLine({ page: 'start', task: sid, ...lane }));
    console.log('');
    console.log(
      `Step: start — ${sid} "${orderText(task)}" has NO verify criterion. No plan, no build.`,
    );
    console.log(
      'Re-send with "verify": "<done-when: named artifact + evidence>" to set it and start.',
    );
    const qLines = questionsBlock(task);
    if (qLines) console.log(qLines);
    return 0;
  }
  // A verify may only be SET here, never replaced, and only on a task the caller named. The
  // unnamed case is the router's pick or `nextLeaf` — a task the sender has not seen — so silently
  // overwriting its done-when destroys the one field the completion gate executes. Filling an
  // empty one is still allowed unnamed: that is the "no plan, no build" flow above, which cannot
  // clobber anything because there is nothing there.
  if (state.verify && state.verify !== task.verify) {
    if (task.verify && !state.task)
      return promptError(
        { page: 'start', task: sid, ...lane },
        `${sid} "${orderText(task)}" already has done-when, and you did not name this task — refusing to overwrite it.`,
        `Start it as it stands: {"page":"start","task":"${sid}"${state.role ? `,"role":"${state.role}"` : ''}}. Meant to correct done-when? {"page":"revise","task":"<short-id>","verify":"<done-when>"}.`,
        '{"help":"revise"} = rewrite task\'s done-when without starting it.',
      );
    await updateTaskFields(db, task.id, { verify: state.verify });
  }

  await flushChangeNotice(db, task.id);
  pendingReviewLine(task, sid);

  // THE ASK, before anything else this page prints — see `askFirstLines`. Everything below it
  // (ancestry, linked messages, the work log, the dispatch brief) is context around an ask the
  // worker already has, which is the order that survives a caller handing back only the head of
  // this page.
  for (const line of askFirstLines(sid, task)) console.log(line);
  // A harness stop that left uncommitted files, when nothing was logged since: the first thing the
  // next worker must deal with (see `src/extension/stopped-dirty.ts`).
  const lastEntry = (task.work_log ?? []).at(-1);
  if (!readOnly && lastEntry?.includes('[stopped-dirty]')) {
    console.log('⚠ PREVIOUS RUN WAS STOPPED WITH UNCOMMITTED CHANGES — handle them first:');
    console.log(`  ${lastEntry}`);
  }
  // Where the task sits, right under what it asks — before the unbounded sections below.
  const context = await loadRecursiveContext(db, task.id);
  for (const line of ancestryLines(context, { messageCount: true })) console.log(line);

  // THE STANDING RULES FOR THIS ASK, immediately after it and before every other section, because
  // this page has four exits (the quality gate, the review checklist, the validator's read-only
  // exit, and the started brief at the bottom) and a worker that leaves by any of them has to have
  // read them. One place, all four. See `topicContextLines`.
  const topicContext = await topicContextLines(
    db,
    task,
    task.state === 'validating' ? 'validate' : 'task',
  );
  for (const line of topicContext) console.log(line);
  if (task.state !== 'validating')
    for (const line of await momentLines(db, task, 'start', {
      subjectOnly: laneRulesInPrompt('task'),
    }))
      console.log(line);

  // Whether the code this task names moved since its premise was last confirmed — see
  // tracker/premise.ts. Not for the validator: it checks the artifact, not the ask.
  if (!readOnly)
    for (const line of premiseLines(sid, premiseMoved(stepProjectRoot(), task))) console.log(line);

  // Children + linked messages
  const children = await getChildren(db, task.id);
  const shownChildren = contextChildren(children);
  const states = await effectiveStatesFor(db, shownChildren);
  if (shownChildren.length > 0) {
    console.log(`Subtasks: ${shownChildren.length}`);
    for (const c of shownChildren) console.log(taskRowFrom(c, states));
  }
  const msgs = await getMessagesForTask(db, task.id);
  if (msgs.length > 0) console.log(linkedMessages(msgs, state.allMessages === true));
  const questionLines = questionsBlock(task, { compact: true });
  if (questionLines) console.log(questionLines);
  for (const line of await linkedContextLines(db, task, sid)) console.log(line);
  // Handoff log: real work already logged on THIS task, in its own words — never reconstructed or
  // fabricated by whoever resumes it. Shown unconditionally (not gated behind the quality-review
  // branch below) so it surfaces on every start, including a plain resume of an already-started
  // task. BOUNDED — see `workLogLines` for what that costs and what names the rest.
  for (const line of workLogLines(task, sid)) console.log(line);

  // Quality review gate: check for prior work / dx_notes. A validator (`readOnly`) reads this block
  // but is never GATED by it — the gate asks "is this ready to START?", a task in `validating`
  // always has prior work (the completion stamp IS dx_notes), and the validator is not starting
  // anything. Ungated it would otherwise swallow every validator's first call and offer it three
  // options it must not take. The prior work itself is exactly what it came to read.
  // ASKED ONCE PER TASK: a task already judged polished (`reviewed_at`) is not gated again — its
  // re-run starts on the first call and reads the prior notes on the started page. Measured
  // 2026-10-18: 44 of 81 runs paid a second `start` for a verdict already given, ~3% of spend.
  if (
    (task.dx_notes || children.length > 0) &&
    state.qualityReview === undefined &&
    task.reviewed_at === undefined
  ) {
    console.log('');
    // This page does NOT start the task, so a fresh worker's cold {"role":"task"} lands here and
    // nowhere else — and it is asked to judge readiness. It carries the same contract the started
    // page does, or that judgment is made blind. Title, done-when and criteria are already in ASK
    // above; repeating them was 7.3% of start-page chars, measured 2026-10-25 (gmvecqteeluizidlt3ip).
    for (const line of [
      ...mergeCheckLines(sid, task),
      ...(await ancestryInheritedLines(db, context)),
      ...answeredDecisions(task),
    ])
      console.log(line);
    console.log('');
    if (task.dx_notes) {
      // Rendered, not dumped: a note this list prints plainly reads as a live instruction, and
      // one retired ruling printed that way cost a worker a whole cycle (ymfjmfk6nwmx6961tflm).
      // The handles are printed here too, so a note found to be wrong can be corrected from the
      // surface that showed it.
      for (const line of priorWorkLines(task.dx_notes, sid)) console.log(line);
    }
    if (!readOnly) {
      console.log('Quality gate: prior work exists. Is this ready to start?');
      console.log(`  Polished: {"page":"start","task":"${sid}","qualityReview":"polished"}`);
      console.log(`  Needs review: {"page":"start","task":"${sid}","qualityReview":"review"}`);
      console.log(`  Re-split: {"page":"split","task":"${sid}"}`);
      return 0;
    }
  }

  // If review needed, show review checklist
  if (state.qualityReview === 'review') {
    console.log('');
    console.log(`Quality review — ${sid} "${orderText(task)}"`);
    console.log('Review checklist:');
    console.log('  □ Prior work is accurate and complete');
    console.log('  □ No dead code or abandoned branches');
    console.log('  □ Dependencies are correct');
    console.log('  □ Tests pass with prior work');
    console.log('');
    console.log('Once reviewed, proceed:');
    console.log(`  {"page":"start","task":"${sid}","qualityReview":"polished"}`);
    return 0;
  }

  // The validator's exit: it has the whole brief above, and it takes no claim on the row. Saying
  // what the state MEANS here is the point — a validator that reads "in-progress" believes someone
  // is still building, and a validator that reads "done" has nothing left to decide.
  if (readOnly) {
    console.log(
      clampVerdict(
        `✓ opened ${sid} "${orderText(task)}" [validating] — read-only; task keeps its state.`,
      ),
    );
    // BEFORE the work, not after it. Whether the tree still matches the one the builder stamped
    // changes what this validator should do — re-run and rule, or read what moved first — so it
    // belongs on the page that opens the task, not only on the receipt that closes it.
    console.log(freshnessLine(parseFootprint(task.footprint), treeFootprint(stepProjectRoot())));
    for (const line of await completionReceiptLines(db, task)) console.log(line);
    console.log(
      // USER RULING, 2026-09-17: unfinished work is sent BACK, not asked about. This line is the
      // first thing a validator reads on the task, so it is where the wrong habit was learned.
      'Its own worker called it finished and nothing has checked that. Verify artifact yourself, then send {"page":"complete",...} to make it done, or {"page":"reject","task":"' +
        sid +
        '","acGaps":[{"ac":N,"gap":"<what is STILL MISSING>"}]} to send it back to worker with gaps recorded. Question is only for decision USER has to make.',
    );
    return 0;
  }
  // A reviewed task skipped the gate, so its prior notes were not printed there: print them here.
  if (task.dx_notes && task.reviewed_at !== undefined && state.qualityReview === undefined) {
    console.log('');
    for (const line of priorWorkLines(task.dx_notes, sid)) console.log(line);
  }
  // No otherInProgress branch here: the guard above already refused that case outright.
  await setTaskState(db, task.id, 'in_progress');
  stampClaim(task.id.toString());
  if (state.qualityReview === 'polished')
    await updateTaskFields(db, task.id, { reviewed_at: Date.now() });
  // The notice is for the user's session watching its subagents; a lane worker is watched by the
  // extension, which reads the row, so in a lane it is only context carried on every later turn.
  if (!harnessRole())
    emitTaskNotification(sid, 'started', `Agent started on task "${orderText(task)}"`);
  const ownChildren = await getChildren(db, task.id);
  console.log(
    subagentDispatchBlock(
      sid,
      task,
      await ancestryInheritedLines(db, context),
      ownChildren.length > 0,
    ),
  );
  for (const line of returnedParentLines(sid, ownChildren)) console.log(line);
  // The files that came WITH the ask, named in the brief itself: a subagent gets only this page's
  // text, so an attachment nobody mentions is an attachment nobody opens (user ruling q9ia45k).
  const startAttachments = attachmentListing(await attachmentsForTask(db, task));
  if (startAttachments !== '') console.log(startAttachments);
  // Before starting the work: the index tags that match this task (see `topicIndexListingLines`).
  // Beside the other "what to send next" lines, never inside the brief — it is a call to make, not
  // a fact about the task.
  for (const line of await topicIndexListingLines(db, task)) console.log(line);
  // An AC over "each of the top N" is N separate units: workers did them in one run, or dropped
  // most, when nothing told them to split (task b8obtg89j17ph375b3ad, 10 specs, 0 extends).
  const perItem = perItemSplitLine(sid, task, ownChildren.length > 0);
  if (perItem !== '') console.log(perItem);
  // The lane brief already names split and extend.
  if (!harnessRole()) console.log('Decompose? {"page":"split"} Tasks: {"page":"extend"}');
  console.log('{"help":"start"} = guidance.');
  // The receipt LAST, so `withVerdictTrailer` has nothing to repeat: printed above the brief it was
  // printed twice on 59 of 67 start pages, measured 2026-10-24.
  console.log(clampVerdict(`✓ started ${sid} "${orderText(task)}" [in-progress].`));
  // "Why did the router pick this?" answered at the moment of the pick, in the only two currencies
  // selection spends — rank, and what it passed over as waiting/parked.
  const why = await explainPick(db, task.id);
  if (why) console.log(explainPickLine(why));
  return 0;
}

/** A task's prior notes as `start` shows them, rendered (see the quality gate), then a blank line. */
function priorWorkLines(notes: string, sid: string): string[] {
  return [
    'Prior work found:',
    ...notePrecedenceLines(notes),
    ...briefNoteLines(notes, sid),
    ...retiredNotesLine(notes, sid),
    ...noteRemeasureLines(notes, sid),
    '',
  ];
}

/**
 * THE TRACKER'S ROOT, not the directory this process happens to sit in.
 *
 * `findProjectRoot()` walks up from `cwd`, so a caller whose tracker lives somewhere else — a test
 * on a temp root, a worker started from a subfolder — had its check copied and run against the
 * DEVELOPER'S repo: measured 2026-09-20, the harness's own `validating-state` suite, rooted in a
 * tmpdir, was rsyncing 580M of this monorepo into `.guide/checkspace` on every completion and
 * timing out at 30s a test. `GUIDE_PROJECT_ROOT` is the tracker the step is operating on and wins;
 * the walk stays as the fallback for a plain CLI run that sets nothing. Same precedence as
 * everywhere else in the tracker (see index.ts).
 */
function stepProjectRoot(): string {
  return process.env.GUIDE_PROJECT_ROOT ?? findProjectRoot();
}

/**
 * Where `split` holds the `parts` of a call that had to stop at the research gate.
 *
 * `step` is stateless — two calls are two processes — so parts sent alongside an unanswered gate
 * used to be read, dropped, and asked for again. Measured 2026-09-04 splitting
 * 150sezbnnpefxnjo96z4: ~11KB of briefs re-sent verbatim to add one `"researchGate":"no"`, through
 * the same shell quoting that is its own filed hazard. They live in `session_state`, the table
 * that already exists for exactly this ("written by one short-lived process and read by another"
 * — db/session-state.ts).
 *
 * KEYED BY TASK, so an abandoned gate can never leak its parts into a different task's split, and
 * ONE-SHOT: `takeSplitParts` deletes as it reads, and the split path takes the row whether or not
 * it ends up using it, so a caller who re-sent `parts` invalidates the stale copy by doing so. A
 * gate abandoned entirely is swept by the table's existing 7-day eviction.
 */
const SPLIT_PARTS_SCOPE = 'split-parts';

async function stashSplitParts(db: Surreal, sid: string, parts: PartDraft[]): Promise<void> {
  await writeSessionState(db, SPLIT_PARTS_SCOPE, sid, JSON.stringify(parts));
}

/** Read and CONSUME the held parts for `sid` — `[]` when the gate carried none. */
async function takeSplitParts(db: Surreal, sid: string): Promise<PartDraft[]> {
  const raw = await takeSessionState(db, SPLIT_PARTS_SCOPE, sid);
  if (raw === '') return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as PartDraft[]) : [];
  } catch {
    return [];
  }
}

/** `split` — decompose a task into subtasks (each with its own verify). */
async function runSplit(db: Surreal, state: StepState): Promise<number> {
  const { task, error } = await resolveTask(db, state.task);
  if (!task)
    return promptError(
      { page: 'split' },
      error ?? 'task not found.',
      'Send: {"page":"split","task":"<short-id>","parts":[{"title":"...","verify":"..."}]}',
      '{"help":"split"} = decomposition.',
    );
  const sid = shortId(task.id);

  // Load and display parent context before split
  const context = await loadRecursiveContext(db, task.id);
  const [splitParent, splitGrandparent] = ancestors(context);
  if (splitParent) {
    console.log('─── PARENT CONTEXT ───');
    const parentSid = shortId(splitParent.task.id);
    const linkedCount = splitParent.linkedMessageIds?.length ?? 0;
    console.log(
      `  Parent: ${parentSid} "${orderText(splitParent.task)}"${linkedCount > 0 ? ` [${linkedCount} message${linkedCount === 1 ? '' : 's'}]` : ''}`,
    );
    if (splitGrandparent) {
      const gpSid = shortId(splitGrandparent.task.id);
      console.log(`  Grandparent: ${gpSid} "${orderText(splitGrandparent.task)}"`);
    }
    console.log('──────────────────────');
  }

  // Before the gate holds them, so a bad title is refused on the call that sent it.
  for (const part of state.parts ?? []) {
    const summaryRefused = summaryRefusal({ page: 'split', task: sid }, part.summary, {
      field: 'title',
      text: part.title ?? '',
    });
    if (summaryRefused !== undefined) return summaryRefused;
  }
  // Research gate: ask if splitting requires research first
  if (state.researchGate === undefined) {
    // The echo is what was RECEIVED (see resendLine's docblock) — this one used to print a
    // `researchGate` the caller never sent AND hide the `parts` they did.
    const sent = state.parts ?? [];
    if (sent.length > 0) await stashSplitParts(db, sid, sent);
    console.log(
      stepLine({ page: 'split', task: sid, ...(state.parts === undefined ? {} : { parts: sent }) }),
    );
    console.log('');
    console.log(clampVerdict(`Step: split — ${sid} "${orderText(task)}"`));
    if (sent.length > 0)
      console.log(
        `Holding the ${sent.length} part(s) you sent — answer gate alone, no need to re-send them.`,
      );
    console.log('Does splitting this task require research first?');
    console.log(`  No research: {"page":"split","task":"${sid}","researchGate":"no"}`);
    console.log(`  Research needed: {"page":"split","task":"${sid}","researchGate":"yes"}`);
    return 0;
  }

  // If research needed, create research subtask before split
  if (state.researchGate === 'yes') {
    if (!state.ask || !state.verify) {
      console.log(stepLine({ page: 'split', task: sid, researchGate: 'yes' }));
      console.log('');
      console.log(clampVerdict(`Step: split — ${sid} "${orderText(task)}"`));
      console.log('Create research subtask first, then split.');
      console.log(
        'Add "ask": "<research scope>", "verify": "<done-when>" (optional "summary") and re-send.',
      );
      console.log(
        `  Example: {"page":"split","task":"${sid}","researchGate":"yes","ask":"Research task decomposition approach","verify":"identify decomposition constraints and document in dx_notes"}`,
      );
      return 0;
    }
    const summaryRefused = summaryRefusal(
      { page: 'split', task: sid, researchGate: 'yes' },
      state.summary,
      {
        field: 'ask',
        text: state.ask,
      },
    );
    if (summaryRefused !== undefined) return summaryRefused;
    // Create research subtask
    const research = await insertTask(db, {
      title: state.ask,
      summary: state.summary ?? state.ask,
      verify: state.verify,
      parent: task.id,
    });
    console.log(
      clampVerdict(`✓ created research subtask ${shortId(research.id)} "${orderText(research)}".`),
    );
    console.log(`Now decompose ${sid} into parts:`);
    const heldForResearch = await readSessionState(db, SPLIT_PARTS_SCOPE, sid);
    if (heldForResearch !== '') {
      console.log(
        `Parts you sent with gated call are still held — send {"page":"split","task":"${sid}","researchGate":"no"} to use them, or send new "parts" to replace them.`,
      );
      return 0;
    }
    console.log(stepLine({ page: 'split', task: sid, parts: [] }));
    console.log(
      'Add "parts": [{"title": "...", "verify": "<done-when>", "summary": "..."}, ...] and re-send.',
    );
    return 0;
  }

  // One-shot: taken whether or not it is used, so parts the caller re-sent invalidate the copy
  // held at the gate instead of outliving it.
  const held = await takeSplitParts(db, sid);
  const sentParts = state.parts ?? [];
  const parts = sentParts.length > 0 ? sentParts : held;
  const fromGate = sentParts.length === 0 && held.length > 0;
  if (parts.length === 0) {
    console.log(stepLine({ page: 'split', task: sid }));
    console.log('');
    console.log(`Step: split — decompose ${sid} "${orderText(task)}" into ordered subtasks.`);
    console.log(
      'Add "parts": [{"title": "...", "verify": "<done-when>", "summary": "..."}, ...] and re-send.',
    );
    console.log('Every part needs its own verify (file paths + line numbers, test commands).');
    console.log('Example verify: "grep -n openTask src/file.ts"');
    return 0;
  }
  for (const part of parts) {
    if (!part.title || !part.verify) {
      return promptError(
        { page: 'split', task: sid },
        'every part needs "title" and "verify".',
        `Each part: {"title":"...","verify":"..."}. Nothing created (all-or-nothing).${fromGate ? ' These were parts held at research gate; they are no longer held — send corrected "parts" with this call.' : ''}`,
        '{"help":"split"} = decomposition.',
      );
    }
  }
  // Note-split gate: quz78yp's ruling — when the parent carries notes and splits into 2+ parts,
  // the notes must be DISTRIBUTED, not silently duplicated onto every subtask. This is a two-stage
  // LLM flow, played out over two step calls with the CALLING agent (the only LLM in this loop —
  // this tracker has no model of its own) doing both halves: PROPOSE a distribution (this gate),
  // then the code JUDGES it deterministically for lossless coverage (right below) and hands any
  // gap back to the same agent to fix, rather than trusting a single unchecked pass.
  const originalNoteBlocks = noteBlocks(task.dx_notes);
  const originalHandles = new Set(originalNoteBlocks.map(b => parseNote(b).id));
  const needsNoteSplit = originalHandles.size > 0 && parts.length >= 2;
  if (needsNoteSplit && !parts.some(p => p.notes !== undefined)) {
    console.log(stepLine({ page: 'split', task: sid, parts }));
    console.log('');
    console.log(
      clampVerdict(
        `Step: split — ${sid} carries ${originalHandles.size} note(s); propose where each goes before the ${parts.length} subtask(s) are created.`,
      ),
    );
    // Every handle, retired ones too: the split must place every original note (judged below).
    for (const line of noteLines(task.dx_notes, { retired: true })) console.log(line);
    console.log(
      'Add "notes": ["<handle>", ...] to EACH part above (same "parts" array, same order) and re-send.',
    );
    console.log(
      'Assign note to ONE part it is genuinely about; only list it on more than one part when idea is really load-bearing for both — do not duplicate every note onto every part by default.',
    );
    console.log('Every original note must end up on at least one part — none may be dropped.');
    return 0;
  }
  // Judge: the union of every part's proposed notes must cover every original handle. Deterministic
  // (not a second model call) because coverage is a fact the code can check outright; what it
  // cannot judge — whether a duplication was WORTHY for a given part — stays the proposing agent's
  // call.
  if (needsNoteSplit) {
    const covered = new Set(parts.flatMap(p => p.notes ?? []));
    const missing = [...originalHandles].filter(h => !covered.has(h));
    if (missing.length > 0) {
      return promptError(
        { page: 'split', task: sid, parts },
        `proposed split drops ${missing.length} original note(s): ${missing.join(', ')}.`,
        'Add each missing handle to whichever part it belongs on and re-send same "parts" array with "notes" filled in. Nothing created yet.',
        '{"help":"split"} = decomposition.',
      );
    }
  }
  const handleToText = new Map(originalNoteBlocks.map(b => [parseNote(b).id, b]));

  const created: TaskRecord[] = [];
  for (const part of parts) {
    const assignedText = (part.notes ?? [])
      .map(h => handleToText.get(h))
      .filter((t): t is string => t !== undefined)
      .join('\n');
    created.push(
      await insertTask(db, {
        title: part.title!,
        summary: part.summary ?? part.title!,
        verify: part.verify,
        parent: task.id,
        ...(assignedText ? { dx_notes: assignedText } : {}),
      }),
    );
  }
  console.log(
    `✓ split ${sid} into ${created.length} subtask(s)${fromGate ? ' (from parts held at research gate)' : ''}:`,
  );
  const splitStates = await effectiveStatesFor(db, created);
  console.log(created.map(t => taskRowFrom(t, splitStates)).join('\n'));
  console.log(await handBackToPool(db, task));
  return 0;
}

/**
 * What a worker does with itself after filing children under the task it was holding — and for a
 * lane worker the answer is: nothing, it is finished for this round.
 *
 * A task that just grew children is not the thing to work right now; its FIRST CHILD is, and
 * `dfsLeaf` already serves children before their parent and re-serves the parent once they are all
 * done. The only thing standing between that and a working loop is the parent's own state: a worker
 * claimed it, so it is `in_progress`, and `dfsLeaf` only ever hands out `open` rows. Left that way
 * the parent is stranded — in progress with nobody in it (the exact defect behind "task lane
 * working, no in-progress task") and its own children unreachable behind it.
 *
 * So filing children RELEASES the parent. This is a handover, not an ending: the task stays open
 * and comes back around to gather what its children produced, as many rounds as it takes. The
 * user's own session drives itself, so it just gets the start line it always got.
 */
async function handBackToPool(db: Surreal, task: TaskRecord): Promise<string> {
  const first = (await getChildren(db, task.id)).find(c => c.state === 'open');
  const startLine = first
    ? `Start first: {"page":"start","task":"${shortId(first.id)}"}`
    : 'No open subtask to start.';
  if (task.state !== 'in_progress') return startLine;
  await setTaskState(db, task.id, 'open');
  if (!harnessRole()) return startLine;
  return [
    `✓ released ${shortId(task.id)} back to pool [open] — it keeps job, it just cannot hold it while children are open.`,
    'YOUR RUN ENDS HERE. Do not start or work child yourself, and do not do its scope in this task:',
    'child scope is done ONLY in the child. Children are served one at a time before this',
    'task, and this task comes back around on its own once they are all done — to gather their',
    'results, file another round if it needs one, or finish. Report what you filed and stop.',
    HANDOVER_KNOWN_LINE,
  ].join('\n');
}

/** Handing over with only part of the children filed is allowed — nobody knows every child ahead
 * (user notes dxeaa58b, dx132f51, task 1vz0lfjxysyykl7wk4mb). What must not happen is a piece the
 * worker ALREADY knows staying unfiled, or a later piece never filed because the parent closed. */
const HANDOVER_KNOWN_LINE =
  'Every piece you KNOW now filed? Missing one → extend it before you stop. Pieces found later: file them when this task comes back.';

/** The brief of a parent whose children are all finished: the moment it either finishes or files
 * the next round. Without this it reads like any leaf and closes on its own slice of the ask —
 * the screw-up the user named on dur4r3ivffwy1z33bdoc (1 child filed against ~194 auditors). */
function returnedParentLines(sid: string, all: TaskRecord[]): string[] {
  if (all.some(c => c.state !== 'done' && c.state !== 'archived')) return [];
  const children = contextChildren(all);
  if (children.length === 0) return [];
  return [
    '',
    `▶ CAME BACK — ${children.length} subtask(s) finished:`,
    ...children.map(c => `    ${shortId(c.id)} [${c.state}] "${orderText(c)}"`),
    '  Before complete: WHOLE ask (body, criteria, message) covered by your own work + these children?',
    '  Gap → work it here, or file EVERY missing piece in ONE Bash command (one extend each, chained) and stop:',
    `    {"page":"extend","task":"${sid}","ask":"<the missing piece>","verify":"<done-when>"}`,
    '  Complete only when nothing is left.',
  ];
}

/**
 * The user's latest word on the task when it ASKS something and nothing was parked after it — the
 * follow-up `complete` must not close over. Latest = newest of their question answers and their
 * live notes; asks = holds a `?`. A question parked at or after it (answered, open or settled)
 * is the reply that holds the task. Measured on 9ptvq77m19ax5z6vxd5g: closed while the follow-ups
 * in answer `qd3cb4h` had only Answers-tab notes, which never hold a task.
 */
function openUserFollowUp(task: TaskRecord): { where: string; text: string } | undefined {
  const questions = task.questions ?? [];
  const said = [
    ...questions.flatMap(q =>
      q.answer && q.answered_at
        ? [{ where: `answer to ${q.id}`, text: q.answer, ms: msOf(q.answered_at) }]
        : [],
    ),
    ...taskNotes(task.dx_notes).flatMap(n =>
      n.author === 'user' && n.at && !n.supersededBy
        ? [{ where: `USER note [${n.id}]`, text: n.text, ms: Date.parse(n.at) }]
        : [],
    ),
  ];
  const latest = said.reduce<(typeof said)[number] | undefined>(
    (a, b) => (!a || b.ms > a.ms ? b : a),
    undefined,
  );
  if (!latest || !latest.text.includes('?')) return undefined;
  const replied = questions.some(q => q.asked_at && msOf(q.asked_at) >= latest.ms);
  return replied ? undefined : latest;
}

/** `complete` — finish a task with evidence, then route to fulfillment checks for its messages. */
/**
 * Where the end-rules stop holds the `complete` it refused, so the re-send is a bare
 * `{"page":"complete","task":"<id>"}`. Measured 2026-10-20: 59 refused completes in 10h, each
 * re-sent whole at ~840 output tokens, mostly with nothing left to do. Keyed by task, stamped with
 * the time it was held: a payload held before this run started is never used. ONE-SHOT, like
 * split parts: any later complete on the task takes the row.
 */
const HELD_COMPLETE_SCOPE = 'held-complete';

async function holdComplete(db: Surreal, sid: string, state: StepState): Promise<void> {
  const { page: _page, task: _task, ...payload } = state;
  await writeSessionState(
    db,
    HELD_COMPLETE_SCOPE,
    sid,
    JSON.stringify({ at: Date.now(), payload }),
  );
}

/** Read and CONSUME the held payload for `task` — `{}` when none was held in this run. */
async function takeHeldComplete(db: Surreal, task: TaskRecord): Promise<Partial<StepState>> {
  const raw = await takeSessionState(db, HELD_COMPLETE_SCOPE, shortId(task.id));
  if (raw === '') return {};
  try {
    const { at, payload } = JSON.parse(raw) as { at: number; payload: Partial<StepState> };
    return at >= (task.started_at ? msOf(task.started_at) : 0) ? payload : {};
  } catch {
    return {};
  }
}

/** How to wait on a complete whose check may pass 4 min. The call blocks while the check runs, and
 * the 5-min cache means no gap between turns may pass 5 min, so the same slice rule as the task
 * worker brief (`src/extension/harness.ts`): start it with `&`, wait in `timeout 240` slices. */
function longCheckWait(call: string): string {
  return (
    `Check may pass 4 min? start complete with shell \`&\`: \`${call} > /tmp/complete.log 2>&1 & echo $!\`, ` +
    'then wait in slices, ONE Bash call each: ' +
    '`timeout 240 sh -c "while kill -0 <pid> 2>/dev/null; do sleep 5; done"; tail -5 /tmp/complete.log` — repeat until job is gone. ' +
    'Why: cache lives 5 min — Bash call over 4 min rewrites whole context.'
  );
}

/** How long an inline `complete` waits for the heavy-check slot before answering that it is busy.
 *  Under 30s, so the call always answers inside a worker's shell limit (task e2kun8ctzx7hx4rrkw9e). */
function inlineSlotWaitMs(): number {
  const n = Number(process.env.GUIDE_HEAVY_SLOT_WAIT_MS);
  return Number.isFinite(n) && n >= 0 ? n : 20_000;
}

async function runComplete(db: Surreal, state: StepState): Promise<number> {
  const { task, error } = await resolveTask(db, state.task);
  if (!task)
    return promptError(
      { page: 'complete' },
      error ?? 'task not found.',
      'Send: {"page":"complete","task":"<short-id>","evidence":"...","check":"..."}',
      '{"help":"complete"} = finish task.',
    );
  const sid = shortId(task.id);
  // ─── Already-done guard ────────────────────────────────────────────────────────────────────
  // FIRST gate, ahead of every other one and ahead of `runCheck`: a second complete on a closed
  // task must cost nothing and change nothing. Measured five times (4r7dke2uvsw28wys4d4h,
  // hve1gp0zm2xm7xicxnic, 0folhc0mofi18k1j3vcf, qfhvf4fq5ubiimra7bpj, btim81hg00i5ur7utwzk — the
  // last three by workers explicitly BRIEFED about this defect, which is why a warning was never
  // going to be the fix). `completeTask` already early-returns on state 'done', so the DB layer
  // was safe; everything that double-fired lives here — the success receipt, the
  // <task-notification>, the appended dx_notes stamp (permanent: there is no dx_notes edit
  // affordance, ifcktt4ahbesca2lodz8) and the re-execution of the recorded check, which for some
  // checks in this repo is minutes.
  //
  // The refusal PRINTS THE EXISTING STAMP because that is what the re-sender wanted: in every
  // measured instance the command was re-run purely to READ a receipt that had scrolled, and that
  // read was a write. And it names the state page, the same deliberate reopen `{"page":"work"}`
  // already offers for this exact case.
  if ((CLOSED_STATES as readonly TaskState[]).includes(task.state)) {
    const stamp = lastVerificationStamp(task);
    return promptError(
      { page: 'complete', task: sid },
      `${sid} is already [${task.state}] — nothing to complete; re-sending would stamp it second time, and stamp cannot be edited off.` +
        `\n${stamp ?? '  (no verification stamp recorded — it was closed before per-AC gate, or by {"page":"state"})'}`,
      `Nothing to do here. Genuinely not finished? reopen it deliberately: {"page":"state","task":"${sid}","to":"open"} — then complete it again.`,
      '{"help":"complete"} = finish task with evidence + check + per-AC verification.',
    );
  }
  const held = await takeHeldComplete(db, task);
  const bare = !state.evidence && !state.check && !state.acChecks && !state.acCoverage;
  if (bare) Object.assign(state, held);
  const openQuestions = (task.questions ?? []).filter(isUnresolved).length;
  if (openQuestions > 0) {
    return promptError(
      { page: 'complete', task: sid },
      `${sid} has ${openQuestions} unanswered question(s) — completing would lose decision.`,
      `Answer first: {"page":"answer","task":"${sid}","question":"<id shown in questions block>","answer":"<their words>"}.`,
      `Wrong task? Move it, never delete it: {"page":"question","task":"${sid}","question":"<id>","move_to":"<the task it is really about>"}.`,
    );
  }
  // Past the context cap, an open criterion is unfinished work, not "verification left": hand off
  // unless the last progress entry says `[done]`. Measured on b8obtg89j17ph375b3ad: capped at
  // 22:14, completed at 22:22 with 9 of 10 specs unfixed. A validator is not the builder; exempt.
  if (task.state !== 'validating' && contextCapBanner()) {
    const recorded = new Set((task.ac_checks ?? []).map(c => c.ac));
    const open = taskCriteria(task)
      .map((_, i) => i + 1)
      .filter(n => !recorded.has(n));
    const last = (task.work_log ?? []).at(-1) ?? '';
    if (open.length > 0 && !last.includes('[done]')) {
      return promptError(
        { page: 'complete', task: sid },
        `${sid} is past context cap with criteria ${open.join(', ')} still open — finishing now would close unfinished work.`,
        `Hand off: {"page":"progress","task":"${sid}","text":"<what you did and found>"}, then ONE {"page":"handoff","task":"${sid}","text":"<exact next step>","files":["<path>:<from>-<to>"]}, and return.\n` +
          `Work really done and only complete left? Log it first: {"page":"progress","task":"${sid}","text":"[done] <what is finished, what shows it>"}, then re-send complete.`,
        '{"help":"handoff"} = continue in fresh session.',
      );
    }
  }
  const followUp = openUserFollowUp(task);
  if (followUp) {
    return promptError(
      { page: 'complete', task: sid },
      `${sid} has open user follow-up (${followUp.where}) with no question parked after it — closing now would leave it unanswered:\n` +
        `  "${clampNotice(followUp.text)}"`,
      `Answers-tab note does not hold task. Their decision? park it: {"page":"question","task":"${sid}","ask":"<decision, options, context>","verify":"<what answer unblocks>","summary":"<~10 words>"}.\n` +
        `Code or evidence already answers it? park it as above, then settle it: {"page":"question","task":"${sid}","question":"<new id>","settled":"<the answer>","evidence":"<what determined it>"}.`,
      '{"help":"question"} = park USER decision on task.',
    );
  }
  // Parent gate: split is documented as all-or-nothing (see {"help":"split"}) — a task with
  // subtasks cannot reach done while any child is still open/in-progress/feedback. Measured
  // recurrence: task 0hd9evcp6frxk16wrro5's parent was marked done via a check that only started
  // ONE of its 5 audit subtasks, proving nothing — 4 stayed open and 1 in-progress at the moment
  // the parent closed.
  const children = await getChildren(db, task.id);
  const states = await effectiveStatesFor(db, children);
  const unfinishedChildren = children.filter(c => c.state !== 'done' && c.state !== 'archived');
  // …with ONE declared exception, because `split` has one meaning while tasks have two shapes:
  //   UMBRELLA — the done-when IS the subtree's outcome. The gate is right; nothing changes.
  //   SURVEY/PLAN — the done-when is satisfied the moment the plan exists ("the census is written
  //     down, one child task exists per rule, and this task ships no product code of its own"),
  //     and the children are follow-up work it files but does not perform. Measured on
  //     s27jbcxmid8kd9iajhf1: the census was done, 19 children were filed with `split`, and the
  //     survey became permanently unstampable — its evidence survived only as a dx_note, which a
  //     later reader cannot tell apart from an abandoned one.
  // The CLI has no model in it and cannot tell the two shapes apart ({"help":"contract"}), so the
  // call is the worker's and is RECORDED: `"subtreeOwned": false`, stamped into dx_notes together
  // with the subtasks that were still open at the time.
  //
  // Why this is not a re-run of 0hd9evcp6frxk16wrro5 (a parent marked done by a check that only
  // STARTED one of its 5 audit subtasks): that parent's criteria WERE the audits. This escape
  // lifts only the STRUCTURAL gate, never the per-AC one — the declarer must still produce its
  // own `checked` + `result` for EVERY criterion, each distinct and each content-bearing, and
  // `acCoverage` is refused outright (see below), so no criterion can be charged to a subtask
  // that has not run. An umbrella worker who sends `subtreeOwned: false` therefore gains nothing:
  // it still has to state what it ran for "the 5 audits are done", and it cannot, because they
  // are not.
  const disclaimsSubtree = state.subtreeOwned === false && unfinishedChildren.length > 0;
  if (unfinishedChildren.length > 0 && !disclaimsSubtree) {
    // A lane worker holding this parent cannot finish it and must not work the children from here,
    // so its round is over — release the claim the way extend/split do, or the parent sits
    // in-progress with nobody in it and its children stay unserved behind it. Reached when a
    // subtask was added by someone else while this worker held the parent.
    const released =
      harnessRole() && task.state === 'in_progress' ? await handBackToPool(db, task) : '';
    return promptError(
      { page: 'complete', task: sid },
      `${sid} has ${unfinishedChildren.length} unfinished subtask(s): ` +
        unfinishedChildren.map(c => `${shortId(c.id)} [${c.state}] "${orderText(c)}"`).join(', ') +
        '.',
      CHILD_SCOPE_LINE +
        '\n' +
        (released
          ? released
          : 'Finish every subtask as its own task — {"page":"start","task":"<short-id>"} for each — then re-send complete.') +
        '\nOr is this SURVEY/PLAN — its done-when satisfied by plan EXISTING, with those children as follow-up work it does NOT perform? ' +
        'Then say so and verify every criterion yourself: re-send with "subtreeOwned": false ' +
        '(no "acCoverage" — unfinished subtask cannot carry your verification).\n' +
        SUBTREE_OWNED_LINE,
      '{"help":"split"} = subtasks are all-or-nothing unless parent declares "subtreeOwned": false.',
    );
  }
  // ─── Per-AC verification gate ──────────────────────────────────────────────────────────────
  // A task's ACs are its CONTRACT, distinct from free-text evidence, and none of them may be
  // assumed. The previous shape of this gate merely COUNTED indices: the worker sent
  // "acDecisions": [1,2,3] and every AC was satisfied at once, without ever stating what was
  // checked or what it showed — so echoing the array was the cheapest passing move and "done"
  // kept meaning "assumed done" (msg bgzviu86, verbatim: "We got very many tasks marked as done,
  // while they were not ... marking a task done when it is not, is a no-go"; measured recurrence
  // before that: task 0hd9evcp6frxk16wrro5 reached done twice with a whole audit AC never worked).
  // Indices are retired. Each criterion now needs its OWN stated check and its OWN stated result.
  //
  // What a task is asked depends on its SHAPE:
  //   ATOMIC (no subtasks) — every AC verified individually, by this worker, now.
  //   BRANCH (has subtasks — all done, per the gate above) — a subtask's ACs were verified by its
  //     own completion, so the parent is asked only about the ACs no subtask covers. guide-cli has
  //     no model inside it ({"help":"contract"}) and therefore cannot judge which parent AC a
  //     subtask AC covers: it prints both AC sets side by side, the AGENT makes the coverage call,
  //     and that call is recorded as "acCoverage" — each entry naming a REAL subtask of this task.
  //   NO ACs — no longer a silent bypass (the whole block used to sit inside `if (acs.length > 0)`,
  //     so an AC-less task skipped verification entirely). Each `;` clause of its done-when is a
  //     criterion verified exactly like an AC; a task with neither is asked what proves it finished.
  // ONE definition, shared with `show`'s board — see `taskCriteria`.
  const criteria = taskCriteria(task);
  const isBranch = children.length > 0 && !disclaimsSubtree;
  // Later entry wins, so a re-send that corrects one AC does not have to re-state the rest. The
  // map is SEEDED from the task's durable record (`ac_checks`, written mid-work via the `ac` page):
  // a criterion already recorded as verified is still verified for THIS completion — the worker
  // proves the task, not that it re-proved everything it already proved. `state.acChecks` (the
  // criteria verified in the final pass) overlay the seed, entry per `ac`.
  // NO seed for a validator: the record holds the BUILDER's claims, and a verdict met by them
  // re-checks nothing (msg zzmclxx1). A task in `validating` is answered by this call's acChecks.
  // A recorded entry carrying `subtask` is a coverage call, seeded as one. A validator inherits it
  // only from a subtask its own validator passed (msg axaw7buj): one that skipped validation was
  // never judged by anyone but its builder, so that criterion is the validator's to check.
  const childBySid = new Map(children.map(c => [shortId(c.id), c]));
  const verified = new Map<number, AcCheck>();
  const coveredBy = new Map<number, string>();
  // The validator's own mid-run records (`validated_acs`) seed its verdict instead, and still pass
  // its proof gate below.
  if (task.state === 'validating')
    for (const c of task.validated_acs ?? []) verified.set(c.ac, { ...c });
  // Stored proofs for criteria since rewritten away are stale, not the caller's error.
  for (const c of (task.ac_checks ?? []).filter(c => c.ac >= 1 && c.ac <= criteria.length)) {
    if (!c.subtask) {
      if (task.state !== 'validating') verified.set(c.ac, { ...c });
    } else {
      const child = childBySid.get(c.subtask);
      if (child && (task.state !== 'validating' || validatedChild(child)))
        coveredBy.set(c.ac, c.subtask);
    }
  }
  for (const c of state.acChecks ?? []) verified.set(c.ac, c);
  for (const c of state.acCoverage ?? []) coveredBy.set(c.ac, c.subtask ?? '');
  for (const n of verified.keys()) coveredBy.delete(n);
  // msg vtf5tgfj: "every subtask is done" is a state the tracker reads — never the user's to confirm,
  // nor a command the validator has to find.
  const trackerSeen = subtasksDoneAcs(criteria, children);
  if (task.state === 'validating')
    for (const [n, read] of trackerSeen)
      if (!verified.has(n) && !coveredBy.has(n))
        verified.set(n, {
          ac: n,
          checked: 'tracker: subtask states of this task',
          result: read,
          noEntryPoint: 'read from the tracker: each subtask proved its own wiring',
        });
  const acEcho = {
    page: 'complete',
    task: sid,
    ...(state.evidence ? { evidence: state.evidence } : {}),
    ...(state.acChecks ? { acChecks: state.acChecks } : {}),
    ...(state.acCoverage ? { acCoverage: state.acCoverage } : {}),
    ...(state.subtreeOwned === undefined ? {} : { subtreeOwned: state.subtreeOwned }),
    ...(state.userEffect ? { userEffect: state.userEffect } : {}),
  };
  // Pending-review gate: new ACs/context that landed on this task WHILE it was in-progress
  // (see TaskRecord.pending_review) must be explicitly reconciled — not just self-attested via
  // the per-AC checks, which a worker that never re-read the task after the change could still
  // satisfy on stale assumptions. This is the hard stop; `acknowledgeReview` is the way through it.
  if (task.pending_review && state.acknowledgeReview !== true) {
    return promptError(
      {
        page: 'complete',
        task: sid,
        ...(state.acChecks ? { acChecks: state.acChecks } : {}),
        ...(state.acCoverage ? { acCoverage: state.acCoverage } : {}),
      },
      `${sid} changed while it was in-progress (new AC or context) and that change has not been reconciled.`,
      `Re-read it — {"page":"work","task":"${sid}"} or {"page":"start","task":"${sid}"} — then re-send complete with "acknowledgeReview": true once you have reconciled against it.`,
      '{"help":"complete"} = finish task with evidence + check + per-AC verification.',
    );
  }
  // END RULES — the user's `moment/end` guidance, done BEFORE the task can close: printed in a
  // brief, it is read at start and forgotten by the end. So the first complete of a run prints them
  // in full and stops once; the re-send goes through. No rule for this task = no stop.
  if (!momentShown(task, 'end')) {
    const rules = await momentLines(db, task, 'end');
    if (rules.length > 0) {
      await appendWorkLog(db, task.id, `[${new Date().toISOString()}] [moment end] rules shown`);
      await holdComplete(db, sid, state);
      console.log(stepLine({ ...acEcho, ...(state.check ? { check: state.check } : {}) }));
      console.log('');
      console.log(`✗ ${sid} NOT complete yet — user end rules first.`);
      for (const line of rules) console.log(line);
      // The re-send runs the held check and prints nothing until it ends: a long one (`npm test`)
      // holds the Bash call past the 5-min cache, so it is waited on in slices.
      const runs = state.check ? ` It runs \`${state.check}\` first, silent.` : '';
      console.log(
        `Done → re-send bare {"page":"complete","task":"${sid}"} — tracker holds payload above.${runs} Changed it? send it whole.`,
      );
      if (state.check)
        console.log(longCheckWait(`guide step '{"page":"complete","task":"${sid}"}'`));
      return 1;
    }
  }
  if (!state.evidence || state.evidence.trim() === '') {
    console.log(
      stepLine({
        page: 'complete',
        task: sid,
        ...(state.acChecks ? { acChecks: state.acChecks } : {}),
        ...(state.acCoverage ? { acCoverage: state.acCoverage } : {}),
      }),
    );
    console.log('');
    await flushChangeNotice(db, task.id);
    pendingReviewLine(task, sid);
    console.log(clampVerdict(`Step: complete — ${sid} "${orderText(task)}".`));
    if (task.verify) console.log(`Verify: ${task.verify}`);

    // Context: ancestors, children, messages
    const context = await loadRecursiveContext(db, task.id);
    for (const line of ancestryLines(context)) console.log(line);
    const shownChildren = contextChildren(children);
    if (shownChildren.length > 0) {
      console.log(`Subtasks: ${shownChildren.length}`);
      for (const c of shownChildren) console.log(taskRowFrom(c, states));
    }
    const msgs = await getMessagesForTask(db, task.id);
    if (msgs.length > 0) console.log(linkedMessages(msgs, state.allMessages === true));
    const qLines = questionsBlock(task);
    if (qLines) console.log(qLines);
    const { kept: useful, hidden } = usefulLog(task.work_log ?? []);
    if (useful.length > 0) {
      const prior = useful.slice(0, -1);
      if (prior.length > 0) {
        console.log(
          `Work log so far (${prior.length} entr${prior.length === 1 ? 'y' : 'ies'} — real, not reconstructed):`,
        );
        for (const entry of prior) console.log(`  ${entry}`);
      }
      if (hidden > 0) console.log(`  ${hiddenLogLine(hidden)}`);
      const last = useful[useful.length - 1];
      console.log('');
      console.log("▶ NEXT STEP (from previous worker's log):");
      console.log(`  ${last}`);
      console.log('');
    }

    console.log('');
    console.log(renderAcVerificationBoard(criteria, verified, coveredBy));
    if (isBranch) console.log(renderSubtaskAcs(children, states));
    console.log(
      'Every criterion above needs its OWN verification — go check it, then say what you did and what came back: ' +
        '"acChecks": [{"ac":1,"checked":"<command run / file+lines read>","result":"<what it showed>"}].',
    );
    if (isBranch)
      console.log(
        'Criterion already verified by one of finished subtasks above? record whose instead of re-checking it: ' +
          '"acCoverage": [{"ac":N,"subtask":"<subtask short-id>"}].',
      );
    console.log('');
    console.log(
      'Add "evidence": "<what you verified, fresh, against NAMED artifact>" and re-send.',
    );
    console.log(
      'Add "check": "<shell cmd, exit 0 = done>" (runs from project root — use absolute or repo-relative paths) and re-send.',
    );
    console.log(
      '  Examples: grep -q "counts(db)" src/step.ts · <folder test command> <file> · <folder typecheck command>',
    );
    // Some runners want a tty and this check runs on a pipe: redirected, one has been measured
    // exiting 0 having printed no summary and run nothing, which an exit-code gate reads as a green
    // suite. gate.ts refuses that shape; how to run the project's tests is the project's to say.
    console.log(
      "  Tests: run them way project's CLAUDE.md / AGENTS.md says — this check has no tty, and runner that needs one can exit 0 having run nothing.",
    );
    console.log('Prose can be faked. Passing command cannot. {"help":"complete"}');
    return 0;
  }
  // ─── Missing-`check` refusal, BY NAME ──────────────────────────────────────────────────────
  // Placed ahead of the per-AC gate on purpose (8euz5tyyqk7j5tyv16q2). A `complete` sent WITH a
  // check whose field never arrived was reported five times, with four different upstream causes
  // — escaped double quotes in the value, a backslash-backtick (an escape JSON does not define),
  // two concatenated JSON objects on stdin, and a backtick the shell command-substituted away.
  // None of them are guide-cli's to fix and all of them look identical from here: a valid JSON
  // object that is simply one field shorter than what the caller composed. What WAS guide-cli's
  // was the asymmetry — an UNKNOWN field name gets a loud named warning, while a LOST KNOWN field
  // fell through to the per-AC board, which never mentions `check`, so the round trip was spent
  // re-verifying criteria instead of re-sending the field. The argv door was the standing suspect
  // and is NOT the cause: several each-parsing tokens are refused outright as a multi-page batch
  // (index.ts, "one request per invocation"), so nothing proceeds field-less through it.
  //
  // Named here, exit 1, with the stdin form that has no shell quoting layer at all.
  if (!state.check || state.check.trim() === '') {
    return promptError(
      { ...acEcho, evidence: state.evidence },
      `"check" is missing from this complete — ${sid} cannot be stamped on prose alone.`,
      'Add "check": "<shell cmd, exit 0 = done>" (runs from project root — use absolute or ' +
        'repo-relative paths) and re-send. guide runs it and refuses non-zero exit.\n' +
        "  Run tests way project's CLAUDE.md / AGENTS.md says — this check has no tty, and runner that needs one can exit 0 having run nothing.\n" +
        '  Certain you DID send one? then shell ate field before guide-cli parsed payload ' +
        '(apostrophe or backtick inside quoted argument, or a `\\` escape JSON does not define) — ' +
        'object arrived valid, just one field shorter. Do not re-quote it on command line: write it with ' +
        'python json.dumps into file and send it on stdin, where no shell quoting applies — `guide step - < payload.json`.',
      '{"help":"complete"} = finish task with evidence + check + per-AC verification.',
    );
  }
  // ─── A stated user effect must be one of the two forms ─────────────────────────────────────
  // See tracker/user-effect.ts. Optional: a project that requires it says so in its own docs.
  const userEffect = parseUserEffect(state.userEffect);
  if (state.userEffect && !userEffect) {
    return promptError(
      { ...acEcho, evidence: state.evidence, check: state.check },
      `${sid}: "userEffect": "${state.userEffect}" is neither form.`,
      'Add "userEffect", one of:\n' +
        '  "reload: <what user sees after Developer: Reload Window>" — bundle is rebuilt (folder build command) and change shows once they reload;\n' +
        '  "none: <why nothing user-visible changed>" — explicit decision, e.g. test-only change.\n' +
        'It is stamped into verification record fulfillment board quotes, so fix user never saw cannot pass as delivered.',
      '{"help":"complete"} = finish task with evidence + check + per-AC verification.',
    );
  }
  // ─── Per-AC verification, enforced ─────────────────────────────────────────────────────────
  // Placed AFTER the evidence page so a worker arriving with nothing still gets the task's full
  // context (ancestry, subtasks, messages, work log) and the criteria board to work from — and
  // BEFORE the check runs, so no criterion can be skipped by a passing command alone.
  if ((state.acDecisions ?? []).length > 0) {
    return promptError(
      { page: 'complete', task: sid, ...(state.evidence ? { evidence: state.evidence } : {}) },
      '"acDecisions" is no longer accepted — list of indices confirms every AC at once and ' +
        'never says WHAT was checked or WHAT result was. That is assumption this gate exists to stop.',
      'Verify each criterion on its own instead: "acChecks": [{"ac":1,"checked":"<the command you ' +
        'ran / file+lines you read>","result":"<what it actually showed>"}] — one entry per criterion.',
      '{"help":"complete"} = per-AC verification.',
    );
  }
  const outOfRange = [...verified.keys(), ...coveredBy.keys()].find(
    n => n < 1 || n > criteria.length,
  );
  if (outOfRange !== undefined) {
    return promptError(
      acEcho,
      `"ac" index ${outOfRange} is out of range — ${sid} has ${criteria.length} criteri${
        criteria.length === 1 ? 'on' : 'a'
      }.`,
      `Use indices 1..${criteria.length}.\n${renderAcVerificationBoard(criteria, new Map(), new Map())}`,
      '{"help":"complete"} = per-AC verification.',
    );
  }
  if (disclaimsSubtree && (state.acCoverage ?? []).length > 0) {
    return promptError(
      acEcho,
      `${sid} declared "subtreeOwned": false — its subtree is NOT finished, so no subtask can carry criterion's verification (still unfinished: ` +
        `${unfinishedChildren.map(c => shortId(c.id)).join(', ')}).`,
      'Drop "acCoverage" and verify every criterion here yourself: "acChecks": [{"ac":1,"checked":"<what you ran/read>","result":"<what it showed>"}]. ' +
        'If criterion really is one of those subtasks\' outcome, this is UMBRELLA after all — drop "subtreeOwned" and finish them first.',
      '{"help":"complete"} = per-AC verification.',
    );
  }
  if (!isBranch && (state.acCoverage ?? []).length > 0) {
    return promptError(
      acEcho,
      `${sid} is ATOMIC — it has no subtasks, so there is no completed subtask whose verification it could inherit.`,
      'Drop "acCoverage" and verify every criterion here, one at a time: ' +
        '"acChecks": [{"ac":1,"checked":"<what you ran/read>","result":"<what it showed>"}].',
      '{"help":"complete"} = per-AC verification.',
    );
  }
  const childSids = children.map(c => shortId(c.id));
  const badRef = [...coveredBy.entries()].find(([, sub]) => !childSids.includes(sub));
  if (badRef) {
    return promptError(
      acEcho,
      `"acCoverage" for criterion ${badRef[0]} names "${badRef[1] || '(nothing)'}", which is not subtask of ${sid}.`,
      `Name one of its subtasks: ${childSids.join(', ')} — or drop entry and verify that criterion yourself here.`,
      '{"help":"complete"} = per-AC verification.',
    );
  }
  const unvalidated =
    task.state === 'validating'
      ? (state.acCoverage ?? []).find(c => !validatedChild(childBySid.get(c.subtask ?? '')!))
      : undefined;
  if (unvalidated) {
    return promptError(
      acEcho,
      `"acCoverage" for criterion ${unvalidated.ac} names subtask ${unvalidated.subtask}, which no validator passed — only its builder judged it.`,
      `Check criterion ${unvalidated.ac} yourself: "acChecks": [{"ac":${unvalidated.ac},"checked":"<what you ran/read>","result":"<what it showed>"}].`,
      '{"help":"complete"} = per-AC verification.',
    );
  }
  for (const [n, entry] of verified) {
    const problem = acCheckProblem(entry);
    if (problem) {
      return promptError(
        acEcho,
        `criterion ${n} — "${criteria[n - 1]}" — is not verified: ${problem}`,
        `Say what you ACTUALLY did for THIS criterion and what came back: {"ac":${n},"checked":"<command run / file+lines read>","result":"<what it showed>"}. ` +
          'If you did not check it, do not write one — go check it, or {"page":"split"} / {"page":"extend"} to get it done first.',
        '{"help":"complete"} = per-AC verification.',
      );
    }
  }
  const resultSeen = new Map<string, number>();
  for (const [n, entry] of verified) {
    const key = (entry.result ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
    const twin = resultSeen.get(key);
    if (twin !== undefined) {
      return promptError(
        acEcho,
        `criteria ${twin} and ${n} were given SAME result text — one verification cannot stand for two criteria (that is bulk attestation again, reworded).`,
        `Re-send every acChecks entry, with criterion ${n}'s "result" saying what ITS own check showed: ` +
          `{"ac":${n},"checked":"<what you ran/read for it>","result":"<what came back for it>"}. ` +
          `One run covers both? quote the part of its output that proves each — criterion ${twin}: "${criteria[twin - 1]}"; criterion ${n}: "${criteria[n - 1]}". ` +
          `Not checked? check it first, or {"page":"extend","task":"${sid}"} to get it done.`,
        '{"help":"complete"} = per-AC verification.',
      );
    }
    resultSeen.set(key, n);
  }
  const unanswered = criteria
    .map((_, i) => i + 1)
    .filter(n => !verified.has(n) && !coveredBy.has(n));
  if (unanswered.length > 0) {
    const next = unanswered[0];
    const board = renderAcVerificationBoard(criteria, verified, coveredBy);
    const subtaskBlock = isBranch ? `\n${renderSubtaskAcs(children, states)}` : '';
    return promptError(
      acEcho,
      `${sid} has ${unanswered.length} criteri${unanswered.length === 1 ? 'on' : 'a'} not yet verified` +
        `${isBranch ? ' and not claimed by any subtask' : ''}.\n${board}${subtaskBlock}`,
      `Go check criterion ${next} — "${criteria[next - 1]}" — against work actually done (run it, read it, look at it), then record THAT: ` +
        `"acChecks": [{"ac":${next},"checked":"<the command you ran / file+lines you read>","result":"<what it showed>"}] ` +
        '— one entry per criterion, each with its own check and its own result; keep entries you already sent and re-send. ' +
        (isBranch
          ? task.state === 'validating'
            ? `Its subtask passed its own validator? record whose: "acCoverage": [{"ac":${next},"subtask":"<one of ${
                children
                  .filter(validatedChild)
                  .map(c => shortId(c.id))
                  .join(', ') || '(none validated)'
              }>"}]. `
            : `Already verified by finished subtask? record whose: "acCoverage": [{"ac":${next},"subtask":"<one of ${childSids.join(', ')}>"}]. `
          : '') +
        'Not fulfilled? do NOT force completion through — fulfil it first: ' +
        `{"page":"split","task":"${sid}"} or {"page":"extend","task":"${sid}"} — both add SUBTASK to this task, ` +
        'and every subtask must finish before this task can complete. ' +
        'Out of scope for this task — neighbouring gap, obstacle, finding? ' +
        '{"page":"capture","ask":"...","verify":"...","summary":"...","confirm":true} files it as finding of this task in one call ' +
        '(complete past it with "subtreeOwned": false). Then come back to complete.',
      '{"help":"complete"} = finish task with evidence + check + per-AC verification.',
    );
  }
  // ─── The builder says which files it changed ───────────────────────────────────────────────
  // USER, 2026-11-11: the validation gate checks every changed file against a guide. The tracker
  // shows what changed since claim; the builder keeps its own, drops other lanes' edits, and says
  // "files":[] outright when it changed nothing.
  if (task.state !== 'validating') {
    if (state.files === undefined) {
      const seen = changedSince(stepProjectRoot(), task.id.toString());
      const shown =
        seen === null
          ? 'No snapshot from claim: list files from your work.'
          : seen.length
            ? `Tree changed since claim:\n${seen
                .slice(0, 60)
                .map(f => `  ${f}`)
                .join('\n')}${seen.length > 60 ? `\n  …${seen.length - 60} more` : ''}`
            : 'Tree unchanged since claim.';
      return promptError(
        { ...acEcho, check: state.check },
        `${sid}: say which files this task changed ("files").\n${shown}`,
        'Re-send with "files":["<path>",…] — keep yours, drop files other lanes changed. Changed nothing = "files":[] (explicit).',
        '{"help":"complete"} = finish task with evidence + check + per-AC verification.',
      );
    }
    // Each send's list replaces the last one: a refused send's extra paths must not stick, and a
    // path neither in the tree nor changed since claim (deleted) is a typo, refused here.
    const root = stepProjectRoot();
    const files = normalizeFiles(root, state.files);
    const changed = new Set(changedSince(root, task.id.toString()) ?? []);
    const ghosts = files.filter(f => !existsSync(join(root, f)) && !changed.has(f));
    if (ghosts.length > 0) {
      return promptError(
        { ...acEcho, check: state.check },
        `${sid}: "files" names paths not in the tree and not changed since claim:\n${ghosts
          .map(f => `  ${f}`)
          .join('\n')}`,
        'Re-send "files" with only paths this task changed (a deleted file counts only if it existed at claim).',
        '{"help":"complete"} = finish task with evidence + check + per-AC verification.',
      );
    }
    await updateTaskFields(db, task.id, { files });
    task.files = files;
  }
  // ─── A validator's "flake" needs a recorded reason ─────────────────────────────────────────
  // Measured 2026-10-03 (msg 6iav0l36): a validator saw a test fail, could not reproduce it, and
  // passed the task calling it "a flake". Unexplained, that word turns any red run into a pass.
  // The reason has to be in the work log as a [finding] naming the flake, where the next reader
  // can weigh it; a verdict that cannot give one is a reject.
  if (task.state === 'validating') {
    const prose = [
      state.evidence,
      ...[...verified.values()].flatMap(c => [c.checked, c.result]),
    ].join('\n');
    const reasoned = (task.work_log ?? []).some(e => e.includes('[finding]') && FLAKE.test(e));
    if (FLAKE.test(prose) && !reasoned) {
      return promptError(
        { ...acEcho, check: state.check },
        `${sid}: this verdict calls a failure a flake, and no reason for that is recorded.`,
        `Log why first, then re-send: {"page":"progress","task":"${sid}","text":"[finding] flake: <test> — <why it is not this task: fails on parent commit too / N re-runs, which failed>"}.\n` +
          `No reason you can name? Failure counts: {"page":"reject","task":"${sid}","acGaps":[{"ac":N,"gap":"<test> failed: <what it printed>"}],"reason":"<one line>"}.`,
        '{"help":"complete"} = finish task with evidence + check + per-AC verification.',
      );
    }
  }
  // ─── A validator's verdict rests on commands, or on the user's eye ─────────────────────────
  // msg 1iiri14g: a judgement-only answer from the validator moved the task to done like a proven
  // one. Each criterion it answers needs a command that runs in its check; one no command can prove
  // (a look, a wording) goes to the user, and only their answer to that confirm question lets it pass.
  // msg yd4roqgm: a read that can fail, run in the validator's own check, is such a command — else
  // every log line, file fact and bundle timestamp was asked of a user who never saw the task.
  const confirmedBy = new Map<number, TaskQuestion>();
  for (const q of task.questions ?? [])
    if (q.answer && !q.answer_retracted_to)
      for (const n of q.confirm_acs ?? []) confirmedBy.set(n, q);
  // ─── A validator accepts like a manual tester ──────────────────────────────────────────────
  // Task 5s0ww9zmqlx28trendby: verdicts passed code that never did what the user asked. Each
  // criterion the validator answers itself says what it exercised from the user's seat and what it
  // saw; anything short of a run says why; and the verdict says how the request is fulfilled.
  // Criteria a validated subtask carries (coveredBy) or the tracker read are not re-accepted.
  if (task.state === 'validating') {
    for (const v of [...verified.values()].sort((a, b) => a.ac - b.ac)) {
      if (trackerSeen.has(v.ac)) continue;
      const problem = acceptanceProblem(v, confirmedBy.has(v.ac));
      if (problem)
        return promptError(
          { ...acEcho, check: state.check },
          `${sid}: criterion ${v.ac} is not accepted — ${problem}`,
          `Assume criterion ${v.ac} is NOT done and try to show it: use the delivered thing the way the user would, and re-send its entry with ` +
            '"accepted":"<what you did to catch it not done → what you saw>","acceptedBy":"run|spec|looked|user" ' +
            '(run = used the delivered thing itself — command, page, doc, finding re-derived — best; spec = a test that specifies the asked behaviour, mocks only at outer boundaries, only where this folder has tests; ' +
            'looked = you looked at it; user = the user confirmed via a "confirmAcs" question) and, unless "run", "acceptedWhyNot":"<why a better kind was impossible>".',
          '{"help":"complete-acs"} = per-criterion proof, wiring and acceptance.',
        );
    }
    // USER, 2026-11-10/11: verdicts read code where the user would have used the work. Every file
    // the task changed (tests, docs aside) belongs to a VALIDATION GUIDE — one per product, bound to
    // paths — and the verdict names every guide it followed. No guide for a file = research, settle
    // the guide set, or ask the user. See guides.ts.
    const gaps = await guideGapLines(db, task, state.guides);
    if (gaps.length)
      return promptError(
        { ...acEcho, check: state.check },
        `${sid}: verdict does not follow guide of every changed file.\n${gaps.join('\n')}`,
        'Read guides: {"page":"guides"}. Follow each covering guide; check lane followed it best it could; name all: "guides":["<product>",…]. ' +
          'File with no guide = its product has none: research how user uses that product, then settle guide set:\n' +
          GUIDE_HOW,
        '{"page":"guides"} = every guide + how to keep set.',
      );
    const request = (state.request ?? '').trim();
    if (request.length < 40 || vacuous(request))
      return promptError(
        { ...acEcho, check: state.check },
        `${sid}: this verdict does not say how the delivery fulfils the request${request ? ` ("${request}" is too thin)` : ''}.`,
        'Re-read the originating messages and the parent ask on the start page, then add ' +
          '"request":"<what was asked, in the user\'s terms → what you saw the delivery do for it>". ' +
          'Criteria that shrank the ask, or children that do not add up to it, are a gap: reject with "acGaps" instead.',
        '{"help":"complete-acs"} = per-criterion proof, wiring and acceptance.',
      );
  }
  // Checkspace decides WHERE and HOW from the recipe store, as this folder sees it.
  useRecipes(await loadRecipes(db, stepProjectRoot()));
  let assembledRun: ReturnType<typeof runCheckSomewhere> | undefined;
  if (task.state === 'validating') {
    const unproven = [...verified.values()].filter(
      v =>
        !confirmedBy.has(v.ac) &&
        !trackerSeen.has(v.ac) &&
        !v.judged?.trim() &&
        acProof(v.checked, state.check ?? '', true) !== undefined,
    );
    if (unproven.length > 0) {
      const ns = unproven.map(v => v.ac).sort((a, b) => a - b);
      // Task upxvxm12, 2026-10-18: 13 of 15 opencode validator runs were refused here first and
      // retried blind. Name the rule and hand over the check that satisfies it.
      const absent = unproven.filter(
        v =>
          acProof(v.checked, state.check ?? '', true) === 'is not a command that ran in this check',
      );
      const fixed = correctedCheck(
        absent.map(v => v.checked!),
        state.check ?? '',
      );
      // Task otb4kccimqgmc0cro5ua, 2026-10-24: 16 refusals on 13 tasks only waited for the validator
      // to re-send `fixed`. Every entry a command it covers? Run it here; exit 0 takes the verdict.
      let failedRun: ReturnType<typeof runCheckSomewhere> | undefined;
      if (
        absent.length === unproven.length &&
        !isNoOpCheck(fixed) &&
        unproven.every(v => acProof(v.checked, fixed, true) === undefined)
      ) {
        const run = runCheckSomewhere(fixed, stepProjectRoot(), undefined, inlineSlotWaitMs());
        if (run.ok) {
          state.check = fixed;
          assembledRun = run;
        } else failedRun = run;
      }
      if (!assembledRun)
        return promptError(
          { ...acEcho, check: state.check },
          `${sid}: verdict rests on judgement for ${ns.map(n => `AC ${n} (${acProof(verified.get(n)!.checked, state.check ?? '', true)})`).join(', ')}. ` +
            'Validator verdict needs each criterion proven by command that runs in its "check".' +
            (failedRun
              ? `\nTracker ran check chaining them — ${fixed} — it exited ${failedRun.exitCode ?? 'without code'}${failedRun.timedOut ? ' (timed out)' : ''}` +
                `${failedRun.output ? `:\n${clampOutput(failedRun.output, 8)}` : '.'}`
              : ''),
          (absent.length > 0
            ? `Rule: each "checked" = one command copied verbatim from "check"; "check" chains them all with \`&&\`. Real commands? re-send with "check":${JSON.stringify(fixed)}
`
            : '') +
            // Audit 6guqongt, 2026-10-22: retries wrote paths relative to the validator's shell cwd.
            `"check" runs from project root ${stepProjectRoot()}, not your shell's cwd: paths relative to root, another dir = \`cd <dir> && <cmd>\`.
` +
            `Command can prove it? put it in "check" and as that criterion's "checked", re-send.
` +
            `Fact on disk the work did not write (log line, file holds/lacks X, bundle newer than source)? Read that fails when false IS proof, entry carries "exception":2 (removal: "exception":5): \`grep -q\`, \`! grep -q\`, \`test <a> -nt <b>\`, \`cmp\` — in "check", never question. File the worker wrote is never proof.
` +
            `Past red step ("test seen failing first")? Entry carries "exception":4, read fix commit <c>'s parent: \`${activeRecipes().vcs.name} show <c>^:<path> | grep -q '<old line>'\`, \`! ${activeRecipes().vcs.name} show <c>^:<test> | grep -q '<test name>'\` — never put pre-fix file back in working copy.
` +
            `Not met? {"page":"reject","task":"${sid}","acGaps":[{"ac":N,"gap":"<what is missing>"}],"reason":"<one line>"}.
` +
            `No command can exist (look on screen, wording, audit)? You check it YOURSELF (re-read, re-measure, look — worker record may be wrong or stale): met → add "judged":"<why it holds>" to that acChecks entry, re-send; not met → reject. ` +
            `Requirement itself unclear? Only then ask user: ` +
            `{"page":"question","task":"${sid}","confirmAcs":[${ns.join(',')}],"unclear":"<what in the requirement is unclear>","ask":"<the reading you need settled>","verify":"user says which reading holds","summary":"<~10 words>"}.`,
          '{"help":"complete"} = finish task with evidence + check + per-AC verification.',
        );
    }
    // msg flxnk7bcrb63stgncy27: a validator wrote "lint not re-run by me", "CI gain unmeasured" and
    // approved. What it says it did not measure is not met by its verdict.
    const admitted = [...verified.values()].filter(v =>
      UNMEASURED.test(`${v.result ?? ''} ${v.judged ?? ''}`),
    );
    if (admitted.length > 0)
      return promptError(
        { ...acEcho, check: state.check },
        `${sid}: verdict says it did not measure ${admitted.map(v => `AC ${v.ac}`).join(', ')} — you may not approve what you did not re-run or measure.`,
        `Run it now and record what came back, or reject: {"page":"reject","task":"${sid}","acGaps":[{"ac":N,"gap":"<what is missing>"}],"reason":"<one line>"}.`,
        '{"help":"complete"} = finish task with evidence + check + per-AC verification.',
      );
  }
  {
    // msg flxnk7bcrb63stgncy27: 7 criteria "judgement only", check `grep -q '## Open leads'
    // progress.md` — a file the worker wrote — and the task moved on. USER REPORT, 2026-11-01:
    // k7vu1byv was approved on `grep -q` of a log. Task 3s1sfe52nl5n77chfino: one proven criterion
    // used to carry the rest; now EACH needs a run, the user's confirm, a done subtask, or a named
    // exception — and a fact read never of a file the work wrote.
    const check = state.check ?? '';
    let written: Set<string> | undefined;
    const gaps: string[] = [];
    for (const v of verified.values()) {
      if (confirmedBy.has(v.ac) || trackerSeen.has(v.ac) || acProof(v.checked, check) === undefined)
        continue;
      if (task.state === 'validating' ? v.judged?.trim() : v.exception === 1) continue;
      if (
        v.exception !== undefined &&
        READ_EXCEPTIONS.has(v.exception) &&
        acProof(v.checked, check, true) === undefined
      ) {
        if (v.exception !== 2) continue;
        written ??= workerWrittenFiles(
          stepProjectRoot(),
          task.started_at ? msOf(task.started_at) : undefined,
          activeRecipes().vcs,
        );
        const own = readsWrittenFile(v.checked!, written);
        if (own === undefined) continue;
        gaps.push(`AC ${v.ac} reads ${own}, a file the work wrote — never proof`);
        continue;
      }
      gaps.push(`AC ${v.ac} has no run-based proof (${acProof(v.checked, check)})`);
    }
    if (gaps.length > 0)
      return promptError(
        { ...acEcho, check: state.check },
        `${sid}: ${gaps.join('; ')}. Each criterion needs its own proof; one proven criterion does not carry another.`,
        'Proof = a run that can fail (test, build, script, measurement) as that criterion\'s "checked", chained into "check". ' +
          'Read stands only as named exception on its entry: "exception":2 fact on disk the work did not write (read that fails when false), ' +
          '"exception":4 red step of test-first read from fix commit\'s parent, "exception":5 removal shown by negated read. ' +
          (task.state === 'validating'
            ? 'No command can exist (look, wording, audit)? "judged":"<why it holds>", or reject.'
            : 'No command can exist (look, wording, audit)? "exception":1 — validator judges it or asks user.') +
          ' File you wrote is never proof. Work not done? Do it, or hand off.',
        '{"help":"complete"} = finish task with evidence + check + per-AC verification.',
      );
  }
  // ─── Work done since the last log entry is logged before done ──────────────────────────────
  // Measured 2026-10-04 (msg rebiwfoz): a worker logged at 01:45, worked 13 more minutes and
  // completed at 01:58 — the validator had nothing on that stretch. The worker's own completion
  // only; a task never started has no run to account for.
  if (task.state === 'in_progress' && task.started_at) {
    const silentMs = Date.now() - lastHolderBeat(task, msOf(task.started_at));
    if (silentMs > COMPLETE_SILENCE_MS) {
      return promptError(
        { ...acEcho, check: state.check },
        `${sid}: ${Math.round(silentMs / 60000)} min since last progress log — that work is not in log, validator cannot see it.`,
        `Log it first, then re-send complete: {"page":"progress","task":"${sid}","text":"<what you did since last entry, what you found>"}.`,
        '{"help":"complete"} = finish task with evidence + check + per-AC verification.',
      );
    }
  }
  // Model-proof gate: a `check` command must be supplied AND pass. Prose can be faked; a passing
  // command cannot. See gate.ts. (msg g26av6u0: guardrails "regardless of how dumb the agent".)
  // Its presence is now settled above, by name, before the per-AC gate.
  if (isNoOpCheck(state.check)) {
    return promptError(
      { ...acEcho, evidence: state.evidence },
      `check "${state.check}" is no-op — it proves nothing.`,
      'Give command that actually inspects artifact (grep changed code, run test, typecheck file).',
      '{"help":"complete"} = finish task with evidence + verify.',
    );
  }
  const root = stepProjectRoot();
  // ─── Uncommitted work and a failing typecheck stop a builder here ──────────────────────────
  // Both are mechanical, so a validator run spent finding them is wasted (validate lane audit,
  // chwmwb8o86nc9tgm7x0n): the builder fixes them now, in the same run. See tracker/tree-gate.ts.
  // A floor whose tool is absent (no VCS, no typecheck script) is not passed, it is UNRUN: named
  // in the stamp, for the validator to cover itself.
  const unrunFloors: string[] = [];
  if (task.state !== 'validating') {
    const uncommitted = uncommittedFiles(root, activeRecipes().vcs);
    if (uncommitted === null) unrunFloors.push('no VCS, so uncommitted work was not checked');
    if (!declaresTypecheck(root))
      unrunFloors.push('no `typecheck` script in package.json, so types were not checked');
    if (uncommitted && uncommitted.length > 0) {
      return promptError(
        { ...acEcho, check: state.check },
        `${sid}: ${uncommitted.length} file(s) under ${root} not committed:\n` +
          uncommitted.map(f => `  ${f}`).join('\n'),
        'Commit them (or revert ones that are not this task), then re-send complete.',
        '{"help":"complete"} = finish task with evidence + check + per-AC verification.',
      );
    }
    const typecheck = typecheckFailure(root);
    if (typecheck) {
      return promptError(
        { ...acEcho, check: state.check },
        `${sid}: folder's typecheck script exited ${typecheck.exitCode ?? 'without code'}:\n  ${typecheck.firstError}`,
        'Fix it, commit, then re-send complete.',
        '{"help":"complete"} = finish task with evidence + check + per-AC verification.',
      );
    }
  }
  // WHERE it runs is decided for it — see checkspace.ts. An ordinary check runs in a private copy
  // of the tree, so a worker editing the real one cannot turn its own half-finished state into a
  // red that means nothing; a check that reaches outside (docker, a port, a database) runs in the
  // tree itself, because a container is bound to the real paths and there is only one port.
  // A check learnt SLOW runs off the lane, on a pinned snapshot of this exact tree — see
  // checkspace.ts. The task waits deferred; a re-sent complete on the same tree takes the result.
  const pinFootprint = assembledRun ? null : treeFootprint(root);
  const pinned = pinFootprint
    ? (pinnedResult(root, state.check, formatFootprint(pinFootprint)) ??
      passedRunForTask(root, task.id.toString(), state.check))
    : null;
  if (
    !assembledRun &&
    !pinned &&
    pinFootprint &&
    task.state === 'in_progress' &&
    isSlowCheck(root, state.check)
  ) {
    const waitsOn = queueSlowCheck(root, state.check, formatFootprint(pinFootprint), {
      task: task.id.toString(),
      payload: currentRawStep ?? '',
    });
    if (waitsOn) {
      await deferTask(db, task.id, {
        on: `${SLOW_CHECK_CONDITION}${waitsOn}`,
        reason: `slow check queued on pinned snapshot of tree: ${state.check}`,
        next: 'nothing: the harness judges it — a pass completes the task, a check failing twice reopens it with the output',
      });
      console.log(
        `⏳ ${sid}: check is slow by its history — queued on pinned snapshot of tree, not run inline.`,
      );
      console.log(
        'Harness judges it: pass completes task, failure is retried once, then reopens task with output attached.',
      );
      console.log('RETURN NOW. Lane is free for another task.');
      return 0;
    }
  }
  const startedAt = Date.now();
  // Presumed slow until it finishes: an inline run killed by the caller's shell limit (Claude Code's
  // is 10 minutes) never reached the record below, so the check stayed unknown and ran inline, and
  // was killed, forever. Now the next `complete` queues it detached. USER, 2026-11-08.
  if (!assembledRun && !pinned)
    recordCheckDuration(
      root,
      state.check,
      Math.max(slowCheckMs(), checkDuration(root, state.check)),
    );
  const result =
    assembledRun ?? pinned ?? runCheckSomewhere(state.check, root, undefined, inlineSlotWaitMs());
  if (!assembledRun && !pinned) recordCheckDuration(root, state.check, Date.now() - startedAt);
  if (!result.ok) {
    console.log(stepLine({ ...acEcho, evidence: state.evidence }));
    console.log('');
    console.log(
      result.unreported
        ? '✗ NOT completed — check exited 0 but nothing ran. Task stays in-progress.'
        : `✗ NOT completed — check exited ${result.exitCode}${result.timedOut ? ' (timed out)' : ''}. Task stays in-progress.`,
    );
    console.log(`  check: ${state.check}`);
    // The cwd the command really got. Without it an app-relative command fails with a message
    // about its PATH and the reader re-writes the path instead of prefixing a `cd`.
    console.log(`  cwd: ${result.cwd} — ${result.why}.`);
    if (result.place === 'copy')
      console.log(
        '  That copy is project root, file for file — path relative to root still works; ' +
          'absolute path into your working tree does NOT.',
      );
    console.log('  Needs another directory? prefix absolute `cd <dir> && ` to check.');
    if (result.unreported) console.log(`  ${result.unreported}`);
    if (result.output) console.log(`  output:\n${clampOutput(result.output)}`);
    console.log('');
    console.log(
      'Failed for TOOL reason (wrong place, missing generated folder, needs real tree), not code? ' +
        'Teach check how: {"page":"learn"} new op, {"page":"recipe"} fix existing one. {"help":"learn"}.',
    );
    console.log('Do actual work, then re-send complete with check that passes.');
    return 0;
  }
  // The record of HOW each criterion was verified travels with the task — a later reader (or the
  // user asking "was this really done?") sees the checks, not a tally that proves nothing.
  // Each criterion says whether a proof RAN for it in this complete (`acProof`) or it rests on
  // judgement — so a suite that tests the happy path cannot stand in, unmarked, for all of them.
  const judgement = new Map<number, string>();
  for (const [n, v] of verified) {
    const why = acProof(v.checked, state.check);
    const q = confirmedBy.get(n);
    if (why && !trackerSeen.has(n))
      judgement.set(
        n,
        q
          ? `${why}; user confirmed (question ${q.id}): ${q.answer}`
          : task.state === 'validating' && v.judged?.trim()
            ? `validator judged — read: ${v.checked}; saw: ${v.result}; holds because: ${v.judged.trim()}`
            : why,
      );
  }
  // WHICH of the two completions this is. A task reaches `validating` when its own worker says it
  // is finished; it reaches `done` only when this page is sent a SECOND time, by the validator that
  // re-ran the check itself. Both stamps are kept — an independent re-check is a different claim
  // from the builder's own, and reading them side by side is the whole value of validating at all.
  // Only the validator's marks criteria verified; the worker's are proofs (USER note dxed0aff).
  const isValidationVerdict = task.state === 'validating';
  const acStamp =
    (isValidationVerdict
      ? `\nCriteria verified (${criteria.length}):\n`
      : `\nCriteria proofs (${criteria.length}), not yet validated:\n`) +
    criteria
      .map((c, i) => {
        const n = i + 1;
        const v = verified.get(n);
        const proof = judgement.has(n)
          ? `judgement only — ${judgement.get(n)}`
          : 'ran in this check';
        return v
          ? `  ${n}. ${c}\n     checked: ${v.checked}\n     result: ${v.result}\n     proof: ${proof}`
          : `  ${n}. ${c}\n     taken from subtask ${coveredBy.get(n)}: ${childVerdict(childBySid.get(coveredBy.get(n)!)!)}`;
      })
      .join('\n') +
    (unrunFloors.length > 0 ? `\nNot checked by machine: ${unrunFloors.join('; ')}` : '') +
    (userEffect ? `\n${userEffectStamp(userEffect)}` : '');
  // Where a SURVEY's evidence lands DURABLY. Without this line a reader of a done parent with open
  // children cannot tell a finished census from an abandoned umbrella; with it the declaration,
  // the count and the subtasks that were still unfinished at stamp time are all in dx_notes, which
  // has no edit affordance, and `lastVerificationStamp` quotes the whole block back on demand.
  const subtreeStamp = disclaimsSubtree
    ? '\nSubtree NOT owned ("subtreeOwned": false) — this task\'s own work is verified; its subtree is not. ' +
      `${unfinishedChildren.length} subtask(s) still unfinished when it was stamped:\n` +
      unfinishedChildren.map(c => `  ${shortId(c.id)} [${c.state}] "${orderText(c)}"`).join('\n')
    : '';
  // THE TREE, AS IT STANDS FOR THIS CLAIM. Taken on both completions: the builder's is stored on
  // the row and the validator's is compared against it, so the receipt can say whether the second
  // pair of eyes looked at the same tree the first one stamped. See tracker/footprint.ts.
  const footprintNow = treeFootprint(root);
  const freshness = isValidationVerdict
    ? freshnessLine(parseFootprint(task.footprint), footprintNow)
    : null;
  const footprintStamp = footprintNow
    ? `\ntree: ${formatFootprint(footprintNow)}${freshness ? `\n${freshness}` : ''}`
    : '';
  // When the worker sent it, against its last log entry: the stretch between them is work the
  // validator has no log of, so the receipt it reads says how long it was.
  const lastLogAt = (task.work_log ?? []).at(-1)?.match(/^\[([^\]]+)\]/)?.[1];
  const sentAt = new Date();
  const logStamp = isValidationVerdict
    ? ''
    : lastLogAt && !Number.isNaN(Date.parse(lastLogAt))
      ? `\nsent: ${sentAt.toISOString()} — ${Math.round((sentAt.getTime() - Date.parse(lastLogAt)) / 60000)} min after last log entry [${lastLogAt}]`
      : `\nsent: ${sentAt.toISOString()} — no progress log entry`;
  const stamp = `${isValidationVerdict ? VALIDATED_STAMP : 'Verified: '}${
    state.evidence
  }\ncheck: ${state.check} → exit 0 (${
    result.place === 'copy' ? 'run in clean copy of tree' : 'run in project root'
  })${result.output ? `\n${clampOutput(result.output, 8)}` : ''}${acStamp}${subtreeStamp}${footprintStamp}${logStamp}`;
  // `completeTask`, NOT a bare `setTaskState(done)`. Completion is not deletion, so the finished
  // id has to be stripped from every dependent's `blocked_by` BY HAND, so the stored rows stay
  // tidy. This used to be the ONLY thing standing between a finished blocker and a dependent
  // pruned out of selection forever; since 0folhc0mofi18k1j3vcf `isBlocked` reads the blocker's
  // STATE too, so a missed strip is inert rather than permanent — the strip is still the write
  // that keeps `blocked_by` honest, not a load-bearing selection guard. The gates
  // above (open questions, unfinished children) deliberately duplicate `completeTask`'s own
  // HasOpenQuestions / HasOpenChildren throws and run FIRST, with far better messages; the throws
  // stay as belt-and-braces for any other caller.
  //
  // STAMP FIRST, STATE SECOND. Writing `dx_notes` re-embeds the task, and the first `embed()` of a
  // process loads the ONNX model — seconds in which the process can be killed. With the state
  // written first, a SIGKILL there left the task in `validating` with no stamp, and neither the
  // worker nor the validator could tell a passed check from a failed one (measured twice on
  // h1qon93mm4o9zfaah12w, exit 137 right after "Loading embedding model"). In this order a kill
  // leaves the task in its previous state, and a re-sent complete finishes it.
  await updateTaskFields(db, task.id, {
    dx_notes: task.dx_notes ? `${task.dx_notes}\n${stamp}` : stamp,
    // The per-AC record the board reads: this completion's checks, each judgement-only one marked.
    // Criteria taken from subtasks are kept beside them, so the validator and board see whose.
    ac_checks: [
      ...[...verified.values()].map(v => ({
        ac: v.ac,
        checked: v.checked!,
        result: v.result!,
        ...(judgement.has(v.ac) ? { judgement: judgement.get(v.ac)! } : {}),
        ...(v.exception !== undefined ? { exception: v.exception } : {}),
        ...wiringOf(v),
        ...acceptanceOf(v),
      })),
      ...[...coveredBy].map(([ac, sub]) => ({
        ac,
        checked: `taken from subtask ${sub}`,
        result: childVerdict(childBySid.get(sub)!),
        subtask: sub,
      })),
    ].sort((a, b) => a.ac - b.ac),
    // Only the BUILDER's footprint is kept: it is the thing the validator compares against, and
    // overwriting it with the validator's own would erase the very number the comparison needs.
    ...(!isValidationVerdict && footprintNow ? { footprint: formatFootprint(footprintNow) } : {}),
    ...(task.pending_review ? { pending_review: undefined } : {}),
    ...(isValidationVerdict && state.request ? { verdict_request: state.request.trim() } : {}),
  });
  const { unblocked, expiring } = await completeTask(db, task.id, {
    allowOpenChildren: disclaimsSubtree,
  });
  const unreadResearch = (task.research ?? []).filter(r => r.state === 'answered' && !r.read);
  if (unreadResearch.length > 0) {
    console.log(
      `⚠ unread research answer(s): ${unreadResearch.map(r => r.id).join(', ')} — read with {"page":"research","task":"${shortId(task.id)}","id":"<id>"}.`,
    );
  }
  const reloadAsk =
    userEffect?.kind === 'reload'
      ? `Reload Window to see it (Developer: Reload Window) — ${userEffect.text}`
      : undefined;
  emitTaskNotification(
    sid,
    'stopped',
    `Agent completed task "${orderText(task)}" (exit 0)${reloadAsk ? ` — ${reloadAsk}` : ''}`,
  );
  // `orderText(task)`, NOT `task.title` — a `title` here is the whole FILING, so both verdict
  // lines named a completed task by a middle-elided clause of its own body: completing
  // ei2db77y2m2yjaapgi7q printed "... is area already (task 2a7dx7zbucgafi3vai27)." and dropped
  // the one-line summary the task already stored. `clampVerdict` is what made that a readable
  // fragment rather than 2000 characters; it cannot NAME the row. Same helper every listing row
  // uses, so a receipt and a listing call the same task the same thing (nwzopqw295iz9aqphd8c).
  console.log(
    clampVerdict(
      isValidationVerdict
        ? `✓ validated ${sid} "${orderText(task)}" — check passed (exit 0); task is now DONE.`
        : `✓ completed ${sid} "${orderText(task)}" — check passed (exit 0); it is now AWAITING VALIDATION, not done.`,
    ),
  );
  if (assembledRun)
    console.log(
      `  "check" lacked some "checked" commands — tracker chained them, ran: ${state.check} → exit 0`,
    );
  // Printed as well as stamped: the verdict line is what the validator reads back, and a receipt
  // that says DONE without saying which tree it was measured on is the receipt this exists to fix.
  if (freshness) console.log(freshness);
  if (judgement.size > 0)
    console.log(
      `Judgement only, no executable proof ran: ${[...judgement.keys()]
        .sort((a, b) => a - b)
        .map(n => `AC ${n}`)
        .join(', ')}.`,
    );
  if (unrunFloors.length > 0) console.log(`Not checked by machine: ${unrunFloors.join('; ')}.`);
  if (reloadAsk) console.log(`▶ Tell user: ${reloadAsk}`);
  console.log('');
  // What this completion GATHERED. A branch task's own evidence is one line about the umbrella;
  // the record of what was actually DONE is the stamp each child wrote when IT completed, so the
  // receipt quotes those back through `verificationRecordOrPointer` — the same reader the
  // fulfillment board uses, never a second parse of the same notes. A child with no stamp
  // (completed before the per-AC gate existed) is still LISTED: dropping it understates what the
  // parent gathered, and if it carries notes the reader is pointed at them by handle rather than
  // told nothing was recorded (x4cg09sxotgnpabi3aee).
  const gathered = children.filter(c => c.state === 'done' || c.state === 'archived');
  if (gathered.length > 0) {
    console.log(`${gathered.length} finished subtask(s) — what this parent gathered:`);
    const childStates = await effectiveStatesFor(db, gathered);
    for (const c of gathered) {
      console.log(taskRowFrom(c, childStates));
      console.log(
        verificationRecordOrPointer(c)
          .split('\n')
          .map(l => `    ${l}`)
          .join('\n'),
      );
    }
    console.log('');
  }
  // A disclaimed subtree is left STANDING, and saying so on the receipt is the point: these rows
  // are still someone's work, and the parent going done must not read as "the subtree is done".
  if (disclaimsSubtree) {
    console.log(
      `${unfinishedChildren.length} subtask(s) left OPEN — "subtreeOwned": false, so this stamp covers this task's own work only:`,
    );
    for (const c of unfinishedChildren)
      console.log(`  ${shortId(c.id)} [${c.state}] "${orderText(c)}"`);
    console.log('They stay in pool — report them back so parent can dispatch them.');
    console.log('');
  }
  // What this completion FREED. Naming it here is the point of routing through `completeTask`:
  // the dependent re-enters selection at exactly the moment the next dispatch decision is made,
  // and a freed task nobody names is a freed task nobody dispatches.
  if (unblocked.length > 0) {
    console.log(`${unblocked.length} task(s) unblocked — they waited only on ${sid}:`);
    for (const t of unblocked) console.log(`  ${shortId(t.id)}  "${orderText(t)}"`);
    console.log('Report them back; parent spawns fresh worker for whichever it picks.');
    console.log('');
  }
  if (expiring.length > 0) {
    console.log(`${expiring.length} archived/context row(s) reached end of their countdown:`);
    // Same shape as `taskRow` and every sibling listing above: short id, marker, then something
    // readable. An archived row's `summary` is routinely EMPTY, so a bare id with nothing after
    // it is all a real receipt printed for 163 rows — fall back to the title.
    for (const e of expiring) {
      const marker = e.kind === 'task' ? 'archived' : 'context';
      const label = clampNotice(e.summary.trim() || e.title);
      console.log(`  ${stripTablePrefix(e.id, e.kind)}  [${marker}] ${label}`);
    }
    console.log('');
  }
  // Every message this task linked whose tasks are now ALL done. NAME them — do not render the
  // fulfillment page. A fulfilled true/false verdict is TRIAGE work, and handing it to the
  // finishing task worker is the same lane-crossing defect as auto-advancing into the next task
  // below: the worker reads its own tool output as instruction, so it either does another lane's
  // job carrying this task's context or (correctly) refuses and the prompt is noise. The parent
  // spawns the triage lane for the verdict. (task nlp3i3m8)
  // Only THIS task's messages: the whole tracker's ready pool printed 60–272 lines of other tasks'
  // messages on every complete (msg:6iav0l36nwcfkw26nzki).
  const own = new Set((task.messages ?? []).map(m => m.toString()));
  // The verdict is now the machine's: every linked task done = addressed (task n64iugj9uypwd6f2ijta).
  const ready = (await listFulfillmentReadyMessages(db)).filter(m => own.has(m.id.toString()));
  for (const m of ready) await markMessageAddressed(db, m.id);
  if (ready.length > 0) {
    console.log(`${ready.length} linked message(s) now fully covered — marked addressed:`);
    for (const m of ready) console.log(`  msg:${shortId(m.id)}  ${clampNotice(m.text)}`);
    console.log('');
  }
  // STOP here — do NOT route onward. A finishing worker reads its own tool output as instruction,
  // so falling through to the router rolled it straight into task two carrying task one's context
  // (breaking one task per worker) and left tasks in-progress with nobody executing them. Naming
  // what is next is fine; handing over a start/work page is not. Picking the next task is the
  // parent's decision, made by spawning a fresh worker. (msg fb9inxp4)
  // …and not even NAMED to the validate lane. For the task lane "here is what is next, but it is
  // not yours" is a useful thing to report upward; to a validator that just returned its verdict it
  // is a task id at the end of the last page it will ever read, and that is all it took.
  const next = harnessRole() === 'validate' ? null : await nextLeaf(db);
  if (next)
    console.log(`Next in pool (someone else's task): ${shortId(next.id)} "${orderText(next)}"`);
  // The TASK lane's genuine last-read surface: this page is where a finishing worker stops, and
  // the two lines below are the ones it acts on. The obstacle prompt goes immediately before them
  // so it is inside, not above, the "you are done now" moment.
  printObstaclePrompt();
  console.log('');
  // The verdict, AGAIN, on the last lines — the head copy above is unreadable in practice. This
  // page's trailer (pool listing, the next task's body, the obstacle block) is hundreds of lines,
  // so a caller piping through `| tail -20` (standard here, because the echoed evidence alone is
  // thousands of characters) saw only SOMEONE ELSE'S task text and could not tell whether its own
  // completion landed. Five workers then re-ran the command purely to read this line, and a
  // re-read of complete is a re-WRITE. Same fix, same reason, as captureTail above (commit qolmqnys).
  console.log(
    clampVerdict(
      isValidationVerdict
        ? `✓ validated ${sid} "${orderText(task)}" — check passed (exit 0); task is DONE. Nothing left to send for it.`
        : `✓ completed ${sid} "${orderText(task)}" — check passed (exit 0), and it is now AWAITING VALIDATION. Nothing left for YOU to send for it.`,
    ),
  );
  console.log('This worker is done — report back. Parent spawns fresh worker for next task.');
  return 0;
}

/** `answer` — record the USER's answer on an embedded question (or resolve a `feedback` task),
 * recorded on the task itself so it re-enters the actionable pool. */
async function runAnswer(db: Surreal, state: StepState): Promise<number> {
  const { task, error } = await resolveTask(db, state.task);
  if (!task)
    return promptError(
      { page: 'answer' },
      error ?? 'task not found.',
      'Send: {"page":"answer","task":"<short-id>","question":"<question id>","answer":"..."}',
      '{"help":"answer"} = record user response.',
    );
  const sid = shortId(task.id);
  if (!state.answer || state.answer.trim() === '') {
    console.log(stepLine({ page: 'answer', task: sid }));
    console.log('');
    console.log(clampVerdict(`Step: answer — ${sid} "${orderText(task)}".`));
    const qLines = questionsBlock(task);
    if (qLines) console.log(qLines);
    else console.log('(no embedded questions on this task)');
    console.log(
      'Add "question": "<the id shown above>" and "answer": "<the user\'s words, verbatim>" and re-send.',
    );
    return 0;
  }
  // Feedback tasks: record the answer and REOPEN — never close. Recording an answer is not
  // evidence the work is finished; only {"page":"complete"} (a real check, exit 0) may mark a
  // task done. This used to jump straight to done with zero implementation ever happening — the
  // exact bug this reopen replaces. A genuine user-facing decision belongs on the questions[]
  // mechanism instead ({"page":"question"}), whose answer path already reopens correctly.
  if (task.state === 'feedback') {
    const reopened = await updateTaskFields(db, task.id, { answer: state.answer });
    await setTaskState(db, task.id, 'open');
    console.log(
      `✓ answer recorded on ${sid} — reopened (open), not done. Finish actual work, then {"page":"complete"}.`,
    );
    // Discovery point: a feedback answer's new content can reveal overlap with another task too
    // — same detection, same record-not-auto-merge treatment as the embedded-question path above.
    const candidates = await findMergeCandidates(db, reopened, state.answer);
    const top = candidates[0];
    if (top) {
      await flagMergeCandidate(db, reopened, top);
      console.log(
        clampVerdict(
          `⚠ possible merge: ${sid} may be same work as ${shortId(top.task.id)} ` +
            `"${orderText(top.task)}" (similarity ${top.similarity.toFixed(2)}) — recorded on ` +
            `${sid} for next worker on it to settle. ${sid} stays actionable.`,
        ),
      );
    }
    return 0;
  }
  const questions = task.questions ?? [];
  if (questions.length === 0) {
    return promptError(
      { page: 'answer', task: sid },
      `${sid} has no embedded questions.`,
      'Park one first: {"page":"question","task":"<short-id>","ask":"<one sentence>"}.',
      '{"help":"question"} = park USER decision on task.',
    );
  }
  const questionId = state.question;
  const target = questions.find(q => q.id === questionId);
  if (!target) {
    console.log(stepLine({ page: 'answer', task: sid }));
    console.log('');
    console.log(`Step: answer — ${sid} has ${questions.length} question(s), addressed by id:`);
    console.log(questionsBlock(task));
    console.log('Add "question": "<id>" and "answer": "<their words>" and re-send.');
    return 0;
  }
  if (target.answer !== undefined) {
    return promptError(
      { page: 'answer', task: sid, question: questionId },
      `question ${questionId} is already answered.`,
      `Pick unanswered id: ${questions
        .filter(isUnresolved)
        .map(q => q.id)
        .join(', ')}.`,
      '{"help":"answer"} = record user response.',
    );
  }
  const { unanswered, merged, mergeCandidate } = await answerTask(
    db,
    task.id,
    state.answer,
    questionId,
  );
  console.log(
    unanswered === 0
      ? `✓ answer recorded on ${sid} ${questionId} — ALL questions answered; ${sid} is actionable again.`
      : `✓ answer recorded on ${sid} ${questionId} — ${unanswered} question(s) still open.`,
  );
  // Merge point: this very answer was the "yes" on a merge-candidate question — the fold task
  // (sid) no longer exists, everything now lives on the keeper.
  if (merged) {
    console.log(
      `⇄ merged ${sid} into ${shortId(merged.into)} "${orderText(merged)}" — ${sid} no longer exists.`,
    );
  }
  // Discovery point: this answer's new content overlapped with another task above the merge
  // threshold — RECORDED (not auto-merged, and not parked as a question) on the task, for whoever
  // next works it to read both tickets and rule. The task stays actionable meanwhile.
  if (mergeCandidate) {
    console.log(
      clampVerdict(
        `⚠ possible merge: ${sid} may be same work as ${shortId(mergeCandidate.task.id)} ` +
          `"${orderText(mergeCandidate.task)}" (similarity ${mergeCandidate.similarity.toFixed(2)}) — ` +
          `recorded on ${sid} for next worker on it to settle. ${sid} stays actionable.`,
      ),
    );
  }
  return 0;
}

/**
 * `question` — the WHOLE lifecycle of an embedded decision, one page, five verbs selected by the
 * fields present (there is no mode flag, and each one addresses the question BY ID, never by
 * position — see `TaskQuestion.id`):
 *
 *   park    `{"task","ask","verify","summary"}`            — a new decision, non-actionable until resolved
 *   move    `{"task","question","move_to"}`                — mis-parked; carry it to the task it is about
 *   revise  `{"task","question","ask"|"verify"|"summary"}` — the ask's premises died; correct it in place
 *   settle  `{"task","question","settled","evidence"}`     — recorded evidence already determines it
 *   answer  `{"page":"answer",...}`                        — the USER's words, and only ever theirs
 *
 * Design note: these are ONE lifecycle rather than a growing pile of one-off flags. Before revise
 * and settle existed, a question could only be answered (which only the user may do) or moved
 * (which relocates the freeze without resolving it), so a question the tracker itself could
 * already answer still cost the user an interruption and held its task out of the pool until they
 * paid it, and a question written from a diagnosis that was later disproved could only be
 * "corrected" by parking a SECOND one and asking the user twice.
 *
 * THE LINE, and it is the whole reason settle is a separate verb from answer: never settle a
 * question whose answer is a genuine PREFERENCE, or a decision about the user's own machine,
 * product or priorities. DO settle one that recorded evidence or the code already determines —
 * and record WHAT determined it.
 */
async function runQuestion(db: Surreal, state: StepState): Promise<number> {
  // The read-back form of `acknowledge` names NO task (it lists every acknowledged question), so
  // it has to run before the task lookup that would otherwise refuse it.
  if (state.acknowledge === true && state.task === undefined) return runQuestionAcknowledged(db);
  const { task, error } = await resolveTask(db, state.task);
  if (!task)
    return promptError(
      { page: 'question' },
      error ?? 'task not found.',
      'Send: {"page":"question","task":"<short-id>","ask":"<one sentence>","verify":"<done-when>","summary":"<~10 words>"}',
      '{"help":"question"} = park user decision.',
    );
  const sid = shortId(task.id);
  if (state.acknowledge === true) return runQuestionAcknowledge(db, state, task, sid);
  if (state.move_to !== undefined) return runQuestionMove(db, state, task, sid);
  if (state.settled !== undefined || state.evidence !== undefined) {
    return runQuestionSettle(db, state, task, sid);
  }
  // A `question` id with no `move_to`/`settled` is addressing an EXISTING question, so the only
  // thing ask/verify/summary can mean there is a revision — parking a new one never names an id
  // (it mints one).
  if (state.question !== undefined) return runQuestionRevise(db, state, task, sid);
  if (!state.ask || String(state.ask).trim() === '') {
    console.log(stepLine({ page: 'question', task: sid }));
    console.log('');
    console.log(
      clampVerdict(`Step: question — park USER decision on ${sid} "${orderText(task)}".`),
    );
    console.log(
      'Task that needs USER decision is non-actionable until answered — it is not worked in meantime.',
    );
    console.log(
      'Add "ask": "<one sentence>", "verify": "<done-when>", "summary": "<~10 words>" and re-send.',
    );
    console.log(
      '"ask" is read by USER and rendered as markdown — {"help":"writing"} says how to write one they can answer at glance.',
    );
    // BEFORE the ask is even written — the earliest point the index can save the interruption, and
    // the cheapest one, because nothing has been composed yet. `resolveQuestionFromTopics` catches
    // the same task one call later; this only means the worker reads the rule before it writes a
    // question about it.
    const carried = await listTopicEntriesForTags(db, questionTopicTags(task.tags ?? [], 'task'), {
      lane: 'task',
    });
    if (carried.length > 0) {
      console.log('');
      console.log(
        clampVerdict(
          `${sid} carries ${carried.length} topic(s) of standing context, and it is read against your ask before user is — question one of these answers is answered from it and never parked:`,
        ),
      );
      for (const { tag, entries } of carried) {
        console.log(`  ${tag} — ${entries.length} entr${entries.length === 1 ? 'y' : 'ies'}`);
        for (const line of entries.flatMap(topicEntryLines)) console.log(line);
      }
      console.log('');
    }
    console.log('{"help":"question"} = full guidance.');
    return 0;
  }
  // ─── Non-holder park guard ─────────────────────────────────────────────────────────────────
  // Parking a question RELEASES the task: the `questions[]` write below flips effective state to
  // 'questions' through the `task_questions_state` DB event, which also clears `started_at`. That
  // is exactly right when the HOLDER parks its own decision — it is the holder pausing itself —
  // and exactly wrong when anybody else does it, because nothing in the park path looked at WHO
  // was calling. Measured on task 9k83sgv4adfljkyezuta (twice): a validator lane parked a question
  // on a task whose worker was mid-edit; the holder was evicted, the freed lane was taken by
  // another worker forty seconds later, and the evicted worker could then neither re-start ("one
  // task at a time") nor write a file (the edit-guard hook refuses every write with no task
  // in_progress). It had no page left to send.
  //
  // The holder cannot be identified per-worker — subagents share the parent session id, pid and
  // environment — so the only thing a caller can offer is the lane it DECLARES, and this guard
  // reads it in the strict direction: only `"role":"task"` — the task lane, the one lane that can
  // be the holder — may park on an in-progress task; every other caller, INCLUDING one that
  // declares nothing, is refused. (guide-cli's first shape of this guard fired on `"role":"triage"`
  // alone and treated an unlabelled caller as the holder, which left the eviction reachable by any
  // lane that simply omitted the field — measured on task r99nea6rr5930k5zu2zh, note dx93e5c3.)
  //
  // Refusing rather than parking-without-release is deliberate, and not a preference: an unanswered
  // question implies `state = 'questions', started_at = NONE` in THREE independent places in
  // db/schema.ts — the `task_questions_state` event, the repair sweep that re-derives it on every
  // connect, and `schemaRepairsPending`'s invariant probe — so "park it but keep the holder
  // in_progress" would be undone by the next connection even if this function wrote it.
  //
  // And the case that produced the measurement was never a user decision in the first place: a
  // validation FINDING belongs on the task as a note or a new task, neither of which touches the
  // holder's lane.
  if (task.state === 'in_progress' && state.role !== 'task') {
    const callerLane = state.role ? { role: state.role } : {};
    // Not silent — the holder learns a stranger tried to park on its run. `sticky: false`: this
    // call is REFUSED and writes nothing, so there is nothing for the holder to reconcile against
    // (see `notifyRunningAgent`'s `sticky` parameter for the measured cost of the other choice).
    await notifyRunningAgent(
      db,
      task,
      state,
      'Question park from another lane arrived while you are working this task. It was refused — ' +
        'nothing was parked and you still hold task.',
      state.role,
      true, // forceNotify: this notice is for the holder whatever lane the caller declared
      false,
    );
    return promptError(
      { page: 'question', task: sid, ...callerLane },
      clampVerdict(
        `${sid} "${orderText(task)}" is in-progress and you have not declared lane holding it — parking question here would evict that worker mid-run.`,
      ),
      `If you ARE worker holding ${sid}, say so and re-send same payload with "role": "task" — parking your OWN decision pauses your own task, which is what that page is for.\n` +
        `If you are not: FINDING is not user decision — record it ({"page":"enrich","task":"${sid}","note":"<what you found>"}) or file it ({"page":"capture","ask":"<one sentence>","summary":"<~10 words>","verify":"<done-when>"}). If it genuinely is user's call, wait for holder to finish and park it then.`,
      '{"help":"question"} = park user decision · {"help":"enrich"} = tell working agent something.',
    );
  }
  // ─── The index answers first ───────────────────────────────────────────────────────────────
  // Before a question costs the user anything, the standing context this task was tagged with is
  // read against the ask. Nothing below this line runs when it already answers. See
  // `resolveQuestionFromTopics`.
  // Never for a confirm ask: what the user sees on screen is not in any index.
  const fromIndex = state.confirmAcs
    ? undefined
    : await resolveQuestionFromTopics(db, state, task, sid);
  if (fromIndex !== undefined) return fromIndex;
  if (state.confirmAcs && task.state !== 'validating')
    return promptError(
      { page: 'question', task: sid, confirmAcs: state.confirmAcs },
      `${sid} is ${task.state}, not validating — "confirmAcs" is a validator's ask for user to confirm criteria no command can prove.`,
      'Drop "confirmAcs" and re-send, or ask it while task is validating.',
      '{"help":"question"} = park user decision.',
    );
  // msg 1jutbo5j: a clear requirement is the validator's to judge; the user is asked only when the
  // requirement itself is unclear, and the question says what is.
  if (state.confirmAcs?.length && !state.unclear?.trim())
    return promptError(
      { page: 'question', task: sid, confirmAcs: state.confirmAcs },
      `${sid}: confirm question names nothing unclear in the requirement. Validator judges clear requirement itself; user is never asked to confirm recorded work.`,
      'Requirement clear and evidence shows it met? complete, that acChecks entry with "judged":"<why it holds>". Not shown met? reject. Requirement truly unclear? re-send with "unclear":"<what in it is unclear>".',
      '{"help":"question"} = park user decision.',
    );
  if (state.confirmAcs?.length) {
    const seen = subtasksDoneAcs(taskCriteria(task), await getChildren(db, task.id));
    const own = state.confirmAcs.filter(n => seen.has(n));
    if (own.length > 0)
      return promptError(
        { page: 'question', task: sid, confirmAcs: state.confirmAcs },
        `${sid}: AC ${own.join(', ')} — ${seen.get(own[0])}. Tracker proves it; user is never asked.`,
        'Drop it from "confirmAcs" (ask only what no command and no tracker state can prove), or complete — the verdict passes it.',
        '{"help":"question"} = park user decision.',
      );
  }
  const questionId = newQuestionId();
  await appendTaskQuestion(db, task.id, {
    ask: state.confirmAcs?.length
      ? `Unclear in the requirement: ${state.unclear!.trim()}\n\n${state.ask}`
      : state.ask,
    asked_at: new DateTime(),
    id: questionId,
    summary: state.summary,
    verify: state.verify,
    ...(state.confirmAcs?.length ? { confirm_acs: state.confirmAcs } : {}),
  });
  // No state write of our own. The questions[] write above already moved the task to 'questions'
  // (task_questions_state), which releases the in-progress lane exactly as pausing did. The
  // `setTaskState(db, task.id, 'open')` that used to sit right here was THE clobber behind the
  // reported bug: it ran immediately after the event and left the task reading 'open' while
  // carrying an unanswered question — and since every worker parks its question on the task it is
  // actively working, this path produced essentially every wrong row on the live board.
  if (task.state === 'in_progress') {
    emitTaskNotification(
      sid,
      'stopped',
      `Agent paused on task "${orderText(task)}" pending user answer`,
    );
    console.log(`✓ question ${questionId} parked on ${sid} — paused (questions) until answered.`);
  } else {
    console.log(`✓ question ${questionId} parked on ${sid} — non-actionable until answered.`);
  }
  console.log(
    `Exit sequence asks it via AskUserQuestion; answering reopens: {"page":"answer","task":"${sid}","question":"${questionId}","answer":"..."}`,
  );
  // The other way a task worker leaves: parking instead of completing. Both agent docs list it as
  // a return condition, so it gets the same prompt as `complete` — a worker that parked is if
  // anything MORE likely to have hit something worth filing.
  if (task.state === 'in_progress') printObstaclePrompt();
  return 0;
}

/**
 * THE AUTO-ANSWER: can the index already answer the question this worker is about to park?
 *
 * The user's ask behind it: "if this answers the LLM's question, it goes ahead and autoanswers
 * (maybe even before placing a question, so the task worker progress is not interrupted)". A
 * question parked on the user freezes its task (`task_questions_state`) and waits for a human; a
 * question the standing context already answers should cost neither.
 *
 * Returns an exit code once it has handled the call, or `undefined` to mean "park it normally" —
 * which is what a task carrying no index context gets, so nothing changes for the tasks nobody has
 * filed a topic against.
 *
 * FOUR OUTCOMES, in the order they are tried:
 *   escalate  `"escalate": true`        the worker has read the context and says it does not
 *                                       answer — park for the user, unchanged.
 *   chosen    `"topicId": "t......"`    the worker names the entry that answers it.
 *   automatic (a carried topic clears `TOPIC_ANSWER_BAR` against the ask) — settled on the spot.
 *   interposed (carried context, none of it close enough) — the park is REFUSED, every carried
 *                                       entry is printed verbatim, and the worker picks one of the
 *                                       two calls above.
 *
 * Why the interposed branch exists at all, and why it refuses rather than parks: the automatic
 * match cannot be trusted on its own. The real embedder is registered only by `cli-main.ts` and the
 * extension host (`embed-model.ts`), so in a VSIX install and in the whole test suite the cosine
 * half of the score is NaN and a bar-clearing match means "the ask repeated the tag's own words".
 * That catches the easy case and misses most of the rest — and every miss it does not catch by
 * hand is a user interruption for something already written down. So a task that carries standing
 * context never parks a question until somebody has looked at that context: either the score did,
 * or the worker did. Neither path reaches the user.
 *
 * The settled question is RECORDED on the task, never swallowed: `questionsBlock` renders it as
 * "settled on evidence (NOT the user's words)" with the entry that determined it, so what the
 * index decided is as auditable as what a user answered. It is resolved at birth, so the task is
 * never flipped to 'questions', the worker keeps its lane, and `{"page":"questions"}` — which
 * lists the UNRESOLVED set — never shows it to the user.
 *
 * An escalation after an automatic answer leaves BOTH rows on the task: the settlement the index
 * offered, and the real question beside it. That is the record worth keeping — a rejected
 * settlement is the clearest evidence there is that an index entry needs fixing.
 */
async function resolveQuestionFromTopics(
  db: Surreal,
  state: StepState,
  task: TaskRecord,
  sid: string,
): Promise<number | undefined> {
  if (state.escalate === true) return undefined;
  const ask = String(state.ask ?? '');
  // Only the task lane parks questions (the non-holder guard above), so it is the asking lane.
  const tags = questionTopicTags(task.tags ?? [], 'task');
  const carried = await listTopicEntriesForTags(db, tags, { lane: 'task' });
  if (carried.length === 0) return undefined;

  if (state.topicId !== undefined && state.topicId.trim() !== '') {
    const entry = await findTopicEntryById(db, state.topicId.trim());
    // Only a tag this task CARRIES may answer it — the same gate the automatic match is held to.
    // An entry from an unvetted subject is a rule nobody judged to govern this work.
    const owner =
      entry && entryFitsLane(entry, 'task') && tags.find(tag => entry.tags.includes(tag));
    if (!entry || !owner)
      return promptError(
        { page: 'question', task: sid, topicId: state.topicId },
        entry
          ? `topic entry ${state.topicId} is filed under ${quotedTags(entry)}, which ${sid} does not carry.`
          : `no topic entry "${state.topicId}" found.`,
        entry
          ? `Judge that subject onto task first ({"page":"topic","task":"${sid}"}), or answer from one of entries ${sid} already carries — re-send ask with no "topicId" to see them.`
          : 'Re-send same ask with no "topicId" and entries this task carries are printed with their handles.',
        '{"help":"question"} = park / move / revise / settle open decision.',
      );
    return settleQuestionFromTopic(db, state, task, sid, ask, {
      entry,
      relevance: 1,
      tag: owner,
    });
  }

  const match = await findTopicAnswer(db, tags, ask, { lane: 'task' });
  if (match) return settleQuestionFromTopic(db, state, task, sid, ask, match);

  console.log(stepLine({ page: 'question', task: sid }));
  console.log('');
  console.log(
    clampVerdict(
      `Step: question — NOT parked. ${sid} carries ${carried.length} topic(s) of standing context, and it is read before user is.`,
    ),
  );
  console.log(`  your ask: ${ask}`);
  console.log('');
  for (const { tag, entries } of carried) {
    console.log(`  ${tag} — ${entries.length} entr${entries.length === 1 ? 'y' : 'ies'}`);
    for (const line of entries.flatMap(topicEntryLines)) console.log(line);
  }
  console.log('');
  console.log(
    `If one of them answers you, answer FROM it — nothing reaches the user and ${sid} stays yours:`,
  );
  console.log(
    `  {"page":"question","task":"${sid}","ask":"<the same ask>","topicId":"<the [t......] handle above>"}`,
  );
  console.log('If none of them does, say so and it goes to user:');
  console.log(
    `  {"page":"question","task":"${sid}","ask":"<the same ask>","verify":"<done-when>","summary":"<~10 words>","escalate":true}`,
  );
  console.log(
    'One of those entries wrong or out of date? Fix INDEX rather than working around it: {"page":"topic","topicId":"<the [t......] handle above>","clear":true}.',
  );
  console.log('Nothing was written.');
  return 0;
}

/**
 * Mint the question ALREADY SETTLED from one index entry — the write both answering paths share.
 *
 * `settled` holds the entry's text VERBATIM, for the reason the whole store exists (`topicEntryLines`):
 * a rule paraphrased into an answer is a different rule. `settled_by` names the tag and the entry's
 * handle, so the reader of the settlement can go and read — or fix — what determined it.
 *
 * It never touches `answer`: the user did not speak, and if they later disagree their answer
 * overrides this in place, with the index's version still readable beside it (`display.ts`).
 */
async function settleQuestionFromTopic(
  db: Surreal,
  state: StepState,
  task: TaskRecord,
  sid: string,
  ask: string,
  answer: TopicAnswer,
): Promise<number> {
  const handle = shortId(answer.entry.id);
  const questionId = newQuestionId();
  const now = new DateTime();
  await appendTaskQuestion(db, task.id, {
    ask,
    asked_at: now,
    id: questionId,
    settled: answer.entry.text,
    settled_at: now,
    settled_by: `topic "${answer.tag}" entry [${handle}] in index`,
    summary: state.summary,
    verify: state.verify,
  });
  console.log(stepLine({ page: 'question', task: sid }));
  console.log('');
  console.log(
    clampVerdict(
      `✓ question ${questionId} on ${sid} ANSWERED FROM THE INDEX — the user was not asked, ${sid} was not parked, and it is still yours.`,
    ),
  );
  console.log(`  ask:           ${ask}`);
  console.log(`  answered from: topic "${answer.tag}", entry [${handle}]`);
  for (const line of topicEntryLines(answer.entry)) console.log(line);
  console.log('');
  console.log('Those are words index holds, verbatim — act on them as part of ask and carry on.');
  console.log(
    `If that entry genuinely does NOT answer you, say so and question goes to user: {"page":"question","task":"${sid}","ask":"<the same ask>","verify":"<done-when>","summary":"<~10 words>","escalate":true}`,
  );
  console.log(
    `Wrong or out of date? Fix INDEX rather than working around it, or every later task is answered same way: {"page":"topic","topicId":"${handle}","clear":true}.`,
  );
  return 0;
}

/** Shared by settle and revise: resolve `state.question` against `task`, or print the questions
 * block and stop. Never guesses a target — the same rule the answer and move paths enforce, for
 * the same reason (every list the reader sees is filtered, so a position names a different
 * question than the one they meant). Returns `undefined` once it has already printed. */
function pickQuestion(
  state: StepState,
  task: TaskRecord,
  sid: string,
  verb: string,
): TaskQuestion | undefined {
  const questions = task.questions ?? [];
  const found = questions.find(q => q.id === state.question);
  if (found) return found;
  console.log(stepLine({ page: 'question', task: sid, question: state.question }));
  console.log('');
  console.log(
    questions.length === 0
      ? `Step: question — ${sid} has no embedded questions to ${verb}.`
      : `Step: question — ${sid} has ${questions.length} question(s), addressed by id, not position:`,
  );
  if (questions.length > 0) console.log(questionsBlock(task));
  console.log(`Add "question": "<id shown above>" and re-send to ${verb} it.`);
  return undefined;
}

/**
 * `{"page":"question","task":"<id>","question":"<qid>","settled":"<what the evidence determines>",
 *  "evidence":"<what determined it>"}` — SETTLE a parked question the tracker already answers.
 *
 * The standing rule used to be an absolute: never answer, the USER answers, not you. That is right
 * about preferences and wrong about everything else — it left questions parked on the user that
 * recorded evidence or the code had already decided, each one costing an interruption and freezing
 * its task until it was paid. The narrowed rule: never settle a genuine PREFERENCE, or a decision
 * about the user's own machine, product or priorities; DO settle what the evidence determines, and
 * NAME the evidence.
 *
 * Deliberately NOT routed through the `answer` page: that page demands "the user's words,
 * verbatim", and a settlement is not an answer. It is stored in its own field (`TaskQuestion
 * .settled`/`settled_by`), rendered with its own marker and its own "NOT the user's words" label
 * (display.ts `questionsBlock`), and it leaves `answer` empty — so a later real answer from the
 * user overrides it in place, with the settlement still readable beside it.
 *
 * Evidence is mandatory, exactly as `supersede-context` never retires a row into thin air but only
 * INTO the row that replaced it. Without it, a settlement is indistinguishable from the fabricated
 * answer this path exists to prevent, so it is refused rather than defaulted. Nothing is deleted:
 * the ask stays readable on its task forever.
 */
async function runQuestionSettle(
  db: Surreal,
  state: StepState,
  task: TaskRecord,
  sid: string,
): Promise<number> {
  const target = pickQuestion(state, task, sid, 'settle');
  if (!target) return 0;
  if (!state.settled || state.settled.trim() === '')
    return promptError(
      { page: 'question', question: target.id, task: sid },
      'no settled value — nothing says what evidence determines.',
      'Add "settled": "<the resolution evidence already determines, one sentence>". If answer is genuine PREFERENCE, or call about user\'s own machine, product or priorities, do NOT settle it — leave it parked for them.',
      '{"help":"question"} = park / move / revise / settle open decision.',
    );
  if (!state.evidence || state.evidence.trim() === '')
    return promptError(
      { page: 'question', question: target.id, task: sid },
      'no evidence named — question is never settled into thin air.',
      'Add "evidence": "<the task, context row, file or measurement reader can go and check>" — settlement must name what determined it, way superseded context row names its replacement.',
      '{"help":"question"} = park / move / revise / settle open decision.',
    );
  if (target.answer)
    return promptError(
      { page: 'question', question: target.id, task: sid },
      `question ${target.id} is already answered by user — their words stand.`,
      "Nothing to settle. If answer needs correcting, that is user's to give again.",
      '{"help":"answer"} = record user\'s answer on embedded question.',
    );
  if (target.settled)
    return promptError(
      { page: 'question', question: target.id, task: sid },
      `question ${target.id} is already settled — determined by: ${target.settled_by}.`,
      'It is already resolved and its task is not parked on it. If settlement was wrong, USER answering it overrides in place.',
      '{"help":"question"} = park / move / revise / settle open decision.',
    );

  const { unresolved } = await settleQuestion(
    db,
    task.id,
    target.id,
    state.settled,
    state.evidence,
  );
  console.log(stepLine({ page: 'question', question: target.id, task: sid }));
  console.log(
    `✓ question ${target.id} on ${sid} SETTLED on evidence — not answer, and never user's words.`,
  );
  console.log(`  ask:          "${target.ask}"`);
  console.log(`  settled:      ${state.settled}`);
  console.log(`  determined by: ${state.evidence}`);
  console.log(
    unresolved === 0
      ? `${sid} has no unresolved questions left — it is actionable/completable again.`
      : `${sid} still has ${unresolved} unresolved question(s).`,
  );
  console.log(
    `Question stays readable on ${sid}, never deleted. If user disagrees, their answer overrides it: {"page":"answer","task":"${sid}","question":"${target.id}","answer":"<their words>"}`,
  );
  return 0;
}

/**
 * `{"page":"question","task":"<id>","question":"<qid>","ask"/"verify"/"summary"}` — REVISE an
 * unresolved question whose premises died, keeping the superseded wording readable.
 *
 * Same shape as `{"page":"revise"}` for a task's title/summary/verify, and for the same reason:
 * the text was written in good faith and is now wrong on the facts, and the only ways to put a
 * corrected version in front of the user were to park a SECOND question (asking them twice, once
 * wrongly) or to move the stale one somewhere and hope. Only the fields actually sent change; the
 * previous wording is pushed onto `TaskQuestion.revisions`, oldest first, so `revisions[0]` is
 * always the original.
 *
 * Refused once the question is resolved in either direction — rewriting the ask a user already
 * answered would silently re-point their recorded words, and rewriting a settled one would
 * re-point the evidence it was matched against.
 */
async function runQuestionRevise(
  db: Surreal,
  state: StepState,
  task: TaskRecord,
  sid: string,
): Promise<number> {
  const target = pickQuestion(state, task, sid, 'revise');
  if (!target) return 0;
  if (target.answer)
    return promptError(
      { page: 'question', question: target.id, task: sid },
      `question ${target.id} is already answered — revising ask would re-point user's recorded words.`,
      `Park new question instead: {"page":"question","task":"${sid}","ask":"<one sentence>","verify":"<done-when>","summary":"<~10 words>"}.`,
      '{"help":"question"} = park / move / revise / settle open decision.',
    );
  if (target.settled)
    return promptError(
      { page: 'question', question: target.id, task: sid },
      `question ${target.id} is already settled on evidence — revising ask would re-point that settlement.`,
      `Park new question instead: {"page":"question","task":"${sid}","ask":"<one sentence>","verify":"<done-when>","summary":"<~10 words>"}.`,
      '{"help":"question"} = park / move / revise / settle open decision.',
    );
  const wanted = { ask: state.ask, summary: state.summary, verify: state.verify };
  if (Object.values(wanted).every(v => v === undefined || String(v).trim() === '')) {
    console.log(stepLine({ page: 'question', question: target.id, task: sid }));
    console.log('');
    console.log(`Step: question — revise ${target.id} on ${sid}, as stored:`);
    console.log(`  ask:     ${target.ask}`);
    console.log(`  verify:  ${target.verify ?? '(none set)'}`);
    console.log(`  summary: ${target.summary ?? '(none set)'}`);
    console.log(
      `Replace any subset: {"page":"question","task":"${sid}","question":"${target.id}","ask":"...","verify":"...","summary":"..."}. Superseded wording is kept readable; question stays unanswered.`,
    );
    return 0;
  }
  const { changed, previous } = await reviseQuestion(db, task.id, target.id, wanted);
  console.log(`✓ question ${target.id} on ${sid} revised — ${changed.join(', ')} updated:`);
  for (const key of changed) console.log(`  ${key} was: "${previous[key] ?? '(none set)'}"`);
  console.log(`  ${changed.map(key => `${key} now: "${wanted[key]}"`).join('\n  ')}`);
  console.log(
    `${target.id} is still unanswered — revising corrects ask, it never resolves one. Original wording stays readable on ${sid}.`,
  );
  return 0;
}

/**
 * `{"page":"retract-answer","task":"<id>","question":"<qid>","to":"<what replaces it>",
 *  "evidence":"<what says the answer was wrong>"}` — mark a WRONG recorded ANSWER retracted.
 *
 * Its own page, not another verb on `question`, because it is the only write that addresses an
 * ANSWERED question and every verb there refuses one on purpose. What it does NOT do is touch the
 * answer: those are the user's words (`TaskQuestion.answer`), so the retraction is stored beside
 * them (`answer_retracted_to`/`_by`) and rendered inline AT the answer by `questionsBlock` and the
 * dispatch brief's `decisions:` block. Both readable, the retracted one marked so plainly it
 * cannot be read as a live instruction — the same shape `supersede-note` gives a retired note.
 *
 * OBSERVED 2026-09-07 (task ea3jtjff86uw6jpdi9yh): the user answered question qeql0rt of task
 * 5aydbzwvpzr1hgmklymc with "guide-cli must be removed", meaning progress-cli, and retracted it in
 * their next message. Nothing could mark the recorded answer, so `show` kept printing the wrong
 * wording unqualified — an instruction to delete the live tracker.
 *
 * `to` is mandatory and never into thin air, exactly as a settlement names its evidence and a
 * superseded context row names its successor; `evidence` is mandatory too, normally the user's own
 * later words quoted, so no answer of theirs is ever marked wrong on an agent's say-so.
 *
 * The question is NOT re-parked — it keeps its answer, so its task keeps working. Whatever
 * replaces the answer carries the open decision; park a fresh question when one is still needed.
 * Refused on an unanswered question (nothing recorded to retract — revise the ask instead).
 */
async function runRetractAnswer(db: Surreal, state: StepState): Promise<number> {
  const { task, error } = await resolveTask(db, state.task);
  if (!task)
    return promptError(
      { page: 'retract-answer' },
      error ?? 'task not found.',
      'Send: {"page":"retract-answer","task":"<short-id>","question":"<question id>","to":"<what replaces the retracted answer>","evidence":"<what says it was wrong, normally the user\'s own later words>"}',
      '{"help":"retract-answer"} = mark wrong recorded answer retracted.',
    );
  const sid = shortId(task.id);
  const target = pickQuestion(state, task, sid, 'retract answer on');
  if (!target) return 0;
  if (!target.answer || target.answer.trim() === '')
    return promptError(
      { page: 'retract-answer', question: target.id, task: sid },
      `question ${target.id} on ${sid} is not answered — there are no recorded words to retract.`,
      `Revise ask in place instead: {"page":"question","task":"${sid}","question":"${target.id}","ask":"...","verify":"...","summary":"..."} — revise keeps superseded wording readable and question unanswered. Settlement is undone same way: user's answer overrides it in place.`,
      '{"help":"question"} = park / move / revise / settle open decision.',
    );
  if (!state.to || state.to.trim() === '')
    return promptError(
      { page: 'retract-answer', question: target.id, task: sid },
      `no replacement named — nothing says what replaces answer on ${target.id}.`,
      'Add "to": "<the question id, task, note or prose that now stands instead>". Answer is never retracted into thin air, same way superseded context row is only ever retired INTO row that replaced it.',
      '{"help":"retract-answer"} = mark wrong recorded answer retracted.',
    );
  if (!state.evidence || state.evidence.trim() === '')
    return promptError(
      { page: 'retract-answer', question: target.id, task: sid },
      `no evidence named — nothing says answer on ${target.id} was wrong.`,
      'Add "evidence": "<what says so — normally user\'s own later words, quoted>". Answer is user\'s words; it is never marked wrong on agent\'s say-so alone.',
      '{"help":"retract-answer"} = mark wrong recorded answer retracted.',
    );
  if (target.answer_retracted_to)
    return promptError(
      { page: 'retract-answer', question: target.id, task: sid },
      `answer on ${target.id} is already retracted in favour of: ${target.answer_retracted_to}.`,
      'It already renders as retracted everywhere. Second call would overwrite that recorded retraction and its evidence, so park new question for whatever is still open.',
      '{"help":"question"} = park / move / revise / settle open decision.',
    );

  const { question } = await retractAnswer(db, task.id, target.id, state.to, state.evidence);
  console.log(stepLine({ page: 'retract-answer', task: sid, question: target.id, to: state.to }));
  console.log(
    `✓ answer on question ${target.id} of ${sid} is RETRACTED — replaced by: ${state.to}. ` +
      "User's words are NOT rewritten; every surface that prints question now marks them " +
      'retracted, inline, at answer.',
  );
  console.log(`  ask:            "${target.ask}"`);
  console.log(`  retracted answer (still readable, do not act on it): ${question.answer}`);
  console.log(`  replaced by:    ${state.to}`);
  console.log(`  retracted on:   ${state.evidence}`);
  console.log(
    `${target.id} keeps its answer, so ${sid} is not re-parked on it — what replaces it carries open decision. Park fresh one if one is still needed: {"page":"question","task":"${sid}","ask":"<one sentence>","verify":"<done-when>","summary":"<~10 words>"}.`,
  );
  return 0;
}

/**
 * `{"page":"question","task":"<id>","question":"<qid>","acknowledge":true}` — the USER has READ a
 * resolved question's answer and wants it off the Progress board.
 *
 * The mirror of `{"page":"note","noteId":"<id>","acknowledge":true}` for the other direction, and
 * deliberately NOT on the `answer` page: that page is the user's voice and nothing else ever
 * writes there, while acknowledging says nothing about the decision.
 *
 * Never a delete. The row keeps its ask, its answer or settlement and every timestamp, and
 * `{"page":"question","acknowledge":true}` (no task) reads the acknowledged set back — which is
 * what makes "it left the view" checkable as distinct from "it was destroyed".
 */
async function runQuestionAcknowledge(
  db: Surreal,
  state: StepState,
  task: TaskRecord,
  sid: string,
): Promise<number> {
  const target = pickQuestion(state, task, sid, 'acknowledge');
  if (!target) return 0;
  if (isUnresolved(target))
    return promptError(
      { page: 'question', question: target.id, task: sid },
      `${target.id} on ${sid} is not answered or settled yet — there is nothing to have read.`,
      'Acknowledging is USER saying they have read resolution. OPEN question leaves board by being answered ({"page":"answer"}) or settled on evidence, never by being acknowledged.',
      '{"help":"question"} = park / move / revise / settle decision.',
    );
  if (target.acknowledged_at !== undefined)
    return promptError(
      { page: 'question', question: target.id, task: sid },
      `${target.id} on ${sid} is already acknowledged — it is off board.`,
      'Read acknowledged set back with {"page":"question","acknowledge":true}.',
      '{"help":"question"} = park / move / revise / settle decision.',
    );
  await acknowledgeQuestion(db, task.id, target.id);
  console.log(stepLine({ page: 'question', task: sid, question: target.id, acknowledge: true }));
  console.log(
    `✓ ${target.id} on ${sid} is ACKNOWLEDGED — off board, NOT deleted. Read it back any time with {"page":"question","acknowledge":true}.`,
  );
  console.log(`  ask:    "${target.ask}"`);
  if (target.answer) console.log(`  answer: ${target.answer}`);
  if (target.settled) console.log(`  settled on evidence (NOT user's words): ${target.settled}`);
  return 0;
}

/**
 * `{"page":"question","acknowledge":true}` with NO task — read back what the user has already
 * acknowledged. This exists so acknowledging is VISIBLY not a delete: the requirement is that an
 * acknowledged item leave the view, not that it stop existing, and a claim like that is worth
 * nothing without a route that shows the rows still there.
 */
async function runQuestionAcknowledged(db: Surreal): Promise<number> {
  const acked = await listAcknowledgedQuestions(db);
  console.log(stepLine({ page: 'question', acknowledge: true }));
  if (acked.length === 0) {
    console.log('Step: question — no answered question has been acknowledged yet.');
    return 0;
  }
  console.log(
    `Step: question — ${acked.length} acknowledged question(s) (off board, still readable):`,
  );
  for (const { task, question } of acked) {
    console.log(`  ${question.id} on ${shortId(task.id)} — "${question.ask}"`);
    if (question.answer) console.log(`    answer: ${question.answer}`);
    if (question.settled)
      console.log(`    settled on evidence (NOT user's words): ${question.settled}`);
  }
  return 0;
}

/**
 * `questions` — every unresolved question in the tracker, in ONE read-only listing, and the route
 * BACK from a question id to the task it is parked on.
 *
 * The gap this closes: a question only ever existed hanging off a task. `questionsBlock` renders a
 * task's questions once you already know the task, and all five `question` verbs (plus `answer`)
 * require `task` AND `question`. Nothing enumerated them — `counts` reported `questions: N` and
 * stopped there — so the only way to see what was parked tracker-wide was a raw HTTP /sql read
 * against the daemon, and a holder of just a question id (the user quoting one back, an
 * orchestrator that logged one) had no route to its task at all. Navigation ran task → question
 * only.
 *
 * Two forms, selected by whether `question` is present:
 *   list    `{"page":"questions"}`                  every unresolved question, oldest first
 *   read    `{"page":"questions","question":"<id>"}` resolve one id to its owning task, full ask
 *
 * Every line printed carries the ready-to-send JSON for the next hop, because a listing whose
 * entries have to be reassembled by hand into another page's payload is a listing that costs a
 * round trip per jump. The list prints the read form; the read form prints `show` (go to the task)
 * and `answer` (resolve it), both with the task id already filled in.
 *
 * Read-only and writes NOTHING: answering is `answer`, settling/moving/revising is `question`.
 */
async function runQuestions(db: Surreal, state: StepState): Promise<number> {
  if (state.question !== undefined && state.question.trim() !== '')
    return runQuestionsRead(db, state.question.trim());

  const open = await listOpenQuestions(db);
  console.log(stepLine({ page: 'questions' }));
  console.log('');
  if (open.length === 0) {
    console.log('Step: questions — nothing is parked: no task is holding unresolved question.');
    return 0;
  }
  console.log(
    `Step: questions — ${open.length} unresolved question(s) across tracker, oldest first:`,
  );
  console.log('');
  for (const { task, question } of open) {
    const sid = shortId(task.id);
    console.log(`  ${question.id}  on ${sid}  "${orderText(task)}"  [${effectiveState(task)}]`);
    console.log(`    ask: ${clampNotice(question.ask)}`);
    if (question.verify) console.log(`    verify: ${clampNotice(question.verify)}`);
    console.log(`    read:   ${JSON.stringify({ page: 'questions', question: question.id })}`);
    console.log(
      `    answer: ${JSON.stringify({
        page: 'answer',
        task: sid,
        question: question.id,
        answer: "<the user's words, verbatim>",
      })}`,
    );
  }
  console.log('');
  console.log(
    'Read-only. Only USER answers question; worker that finds recorded evidence already ' +
      'determines one settles it: {"page":"question","task":"<id>","question":"<qid>",' +
      '"settled":"<what it is>","evidence":"<what determined it>"}.',
  );
  return 0;
}

/** The read form of `questions`: one question id → its owning task, its FULL ask, and the two
 *  payloads that act on it. Deliberately unclamped — this page is reached because somebody wants
 *  the whole ask, and the listing above is where the short form lives. */
async function runQuestionsRead(db: Surreal, questionId: string): Promise<number> {
  const found = await findQuestionById(db, questionId);
  if (!found) {
    const open = await listOpenQuestions(db);
    return promptError(
      { page: 'questions', question: questionId },
      `no question "${questionId}" exists on any task.`,
      open.length === 0
        ? 'Nothing is parked at all — send {"page":"questions"} to confirm.'
        : `Open question ids right now: ${open.map(q => q.question.id).join(', ')}. ` +
            'List them with their tasks: {"page":"questions"}.',
      '{"help":"questions"} = list every open question, or resolve one id to its task.',
    );
  }
  const { task, question } = found;
  const sid = shortId(task.id);
  console.log(stepLine({ page: 'questions', question: question.id }));
  console.log('');
  console.log(
    clampVerdict(
      `Step: questions — ${question.id} is parked on ${sid} "${orderText(task)}" ` +
        `[${effectiveState(task)}].`,
    ),
  );
  console.log('');
  console.log(`ask: ${question.ask}`);
  if (question.verify) console.log(`verify: ${question.verify}`);
  if (question.summary) console.log(`summary: ${question.summary}`);
  for (const [i, revision] of (question.revisions ?? []).entries()) {
    console.log(`revised ${i + 1}×, previously: "${revision.ask}"`);
  }
  console.log('');
  // The status line answers the reader's real first question — is this still waiting on me? — and
  // it has to distinguish a settlement from an answer, because a settlement is a worker's
  // conclusion and must never be read back as something the user said.
  if (question.answer !== undefined && question.answer_retracted_to) {
    console.log(`status: ANSWERED, then RETRACTED — do not act on it: ${question.answer}`);
    console.log(`        replaced by: ${question.answer_retracted_to}`);
  } else if (question.answer !== undefined) {
    console.log(`status: answered by user: ${question.answer}`);
  } else if (question.settled) {
    console.log(`status: settled on evidence (NOT user's words): ${question.settled}`);
    console.log(`        determined by: ${question.settled_by ?? '(unrecorded)'}`);
  } else {
    console.log('status: OPEN — waiting on user, and holding its task out of pool.');
  }
  console.log('');
  console.log(`Go to task:  ${JSON.stringify({ page: 'show', task: sid })}`);
  if (isUnresolved(question)) {
    console.log(
      `Answer it:       ${JSON.stringify({
        page: 'answer',
        task: sid,
        question: question.id,
        answer: "<the user's words, verbatim>",
      })}`,
    );
  }
  console.log(`Its task's other questions: ${JSON.stringify({ page: 'work', task: sid })}`);
  return 0;
}

/** `{"page":"question","task":"<from>","question":"<qid>","move_to":"<to>"}` — REASSIGN an already
 * parked question to the task it is actually about. A question mis-parked on an unrelated task
 * blocks that task's completion forever, and the outs on the wrong task are poor: answering it is
 * the user's alone, settling it needs evidence that task does not hold, and deleting it destroys a
 * real pending decision. Moving preserves the question verbatim (id, ask, verify, summary, any
 * answer, any settlement and its revision history) and just changes which task carries it:
 * the source becomes completable again, the destination becomes non-actionable until answered. */
async function runQuestionMove(
  db: Surreal,
  state: StepState,
  task: TaskRecord,
  sid: string,
): Promise<number> {
  const { task: dest, error: destError } = await resolveTask(db, state.move_to);
  if (!dest)
    return promptError(
      { page: 'question', task: sid, question: state.question },
      destError ?? `destination task "${state.move_to}" not found.`,
      'Send "move_to": "<short-id of task question is actually about>".',
      '{"help":"question"} = park / move user decision.',
    );
  const destSid = shortId(dest.id);
  // By short id: two lookups of the same row return distinct RecordId objects, so `===` on them
  // is always false and a self-move would silently DUPLICATE the question (stale dest.questions).
  if (destSid === sid)
    return promptError(
      { page: 'question', task: sid },
      `${destSid} is task question is already on — nothing to move.`,
      'Send "move_to": "<a DIFFERENT task\'s short-id>".',
      '{"help":"question"} = park / move user decision.',
    );
  if (dest.state === 'done' || dest.state === 'archived')
    return promptError(
      { page: 'question', task: sid, question: state.question },
      `${destSid} is ${dest.state} — question parked there would never be asked.`,
      'Move it onto open task, or capture new task for decision first: {"page":"capture","ask":"..."}.',
      '{"help":"question"} = park / move user decision.',
    );
  const questions = task.questions ?? [];
  if (questions.length === 0)
    return promptError(
      { page: 'question', task: sid },
      `${sid} has no embedded questions to move.`,
      'Park one instead: {"page":"question","task":"<short-id>","ask":"<one sentence>","verify":"<done-when>","summary":"<~10 words>"}.',
      '{"help":"question"} = park / move user decision.',
    );
  // By id, never by position — the same rule the answer page enforces (see TaskQuestion.id).
  const moved = questions.find(q => q.id === state.question);
  if (!moved) {
    console.log(stepLine({ page: 'question', task: sid, move_to: destSid }));
    console.log('');
    console.log(
      `Step: question — ${sid} has ${questions.length} question(s), addressed by id, not position:`,
    );
    console.log(questionsBlock(task));
    console.log('Add "question": "<id shown above>" and re-send to move it.');
    return 0;
  }
  await updateTaskFields(db, task.id, { questions: questions.filter(q => q.id !== moved.id) });
  await updateTaskFields(db, dest.id, { questions: [...(dest.questions ?? []), moved] });
  const stillOpen = questions.filter(q => q.id !== moved.id && isUnresolved(q)).length;
  const unanswered = isUnresolved(moved);
  console.log(`✓ question ${moved.id} moved from ${sid} to ${destSid} — "${moved.ask}"`);
  console.log(
    stillOpen === 0
      ? `${sid} has no unanswered questions left — it is actionable/completable again.`
      : `${sid} still has ${stillOpen} unanswered question(s).`,
  );
  if (unanswered && dest.state === 'in_progress') {
    // Same as the park path above: moving the question onto `dest` already put it in 'questions',
    // so a state write here would only clobber that back to 'open'.
    emitTaskNotification(
      destSid,
      'stopped',
      `Agent paused on task "${orderText(dest)}" pending user answer`,
    );
    console.log(`${destSid} paused (questions) until answered.`);
  } else if (unanswered) {
    console.log(`${destSid} is non-actionable until answered.`);
  }
  if (unanswered)
    console.log(
      `Answering reopens it: {"page":"answer","task":"${destSid}","question":"${moved.id}","answer":"..."}`,
    );
  return 0;
}

/**
 * `note` — Mechanism B: something the USER asked CLAUDE (context, an explanation), the INVERSE
 * direction from `{"page":"question"}` (a decision Claude needs FROM the user). Accumulate it
 * here, answer it immediately (preferred) or whenever convenient, and it is surfaced ONCE in the
 * end-of-session report (`guide report`) — never blocking, never gating any task's completion.
 *
 * NEVER use this for a genuine user-facing product/architecture decision — that belongs on
 * {"page":"question"} instead, whose answer path reopens the task for real work. This page has no
 * bearing on any task's state at all.
 */
async function runNote(db: Surreal, state: StepState): Promise<number> {
  // `"acknowledge":true` with NO noteId: read back what the user has already acknowledged. This
  // exists so acknowledging is visibly not a delete — the requirement was that an acknowledged
  // item leave the board, not that it stop existing.
  if (state.acknowledge === true && !state.noteId) {
    const acked = await listAcknowledgedNotes(db);
    console.log(stepLine({ page: 'note', acknowledge: true }));
    console.log('');
    if (acked.length === 0) {
      console.log('Step: note — nothing acknowledged yet.');
      return 0;
    }
    console.log(`Step: note — ${acked.length} acknowledged (off board, still readable):`);
    for (const n of acked) {
      console.log(`  [${shortId(n.id)}] ${n.ask}`);
      if (n.answer !== undefined) console.log(`      → ${n.answer}`);
    }
    return 0;
  }

  // Answering a previously-pending note.
  if (state.noteId) {
    const note = await findNoteById(db, state.noteId);
    if (!note)
      return promptError(
        { page: 'note', noteId: state.noteId },
        `no note "${state.noteId}" found.`,
        'Check id — it is printed when note is first parked.',
        '{"help":"note"} = accumulate-and-report Claude-owed answers.',
      );
    // The USER acknowledging an answer: it leaves the board, the row stays.
    if (state.acknowledge === true) {
      if (note.answer === undefined)
        return promptError(
          { page: 'note', noteId: state.noteId },
          `note "${state.noteId}" has no answer yet — nothing to acknowledge.`,
          `Answer it first: {"page":"note","noteId":"${state.noteId}","answer":"..."}`,
          '{"help":"note"} = accumulate-and-report Claude-owed answers.',
        );
      if (note.acknowledged_at !== undefined)
        return promptError(
          { page: 'note', noteId: state.noteId },
          `note "${state.noteId}" is already acknowledged.`,
          'Read it back any time: {"page":"note","acknowledge":true}.',
          '{"help":"note"} = accumulate-and-report Claude-owed answers.',
        );
      await acknowledgeNote(db, note.id);
      console.log(
        `✓ note ${state.noteId} acknowledged — off board, still readable: {"page":"note","acknowledge":true}.`,
      );
      return 0;
    }
    if (!state.answer || state.answer.trim() === '') {
      console.log(stepLine({ page: 'note', noteId: state.noteId }));
      console.log('');
      // An answered note reads back in full, so a report delivered as a note can be checked.
      if (note.answer !== undefined) {
        const where = note.acknowledged_at !== undefined ? 'acknowledged' : 'on user board';
        console.log(`Step: note ${state.noteId} — answered, ${where}.`);
        console.log(`Ask: ${note.ask}`);
        console.log('Answer:');
        console.log(note.answer);
        console.log('');
        console.log('Wrong? Re-send with "answer": "<corrected answer>" — it replaces this one.');
        return 0;
      }
      console.log(`Step: note — answer "${note.ask}".`);
      console.log('Add "answer": "<your answer>" and re-send.');
      return 0;
    }
    const replaced = note.answer !== undefined;
    await answerNote(db, note.id, state.answer, { replace: true });
    console.log(
      replaced
        ? `✓ answer on note ${state.noteId} replaced — back on user board with corrected text.`
        : `✓ answer recorded on note ${state.noteId} — parked for end-of-session report (not blocking, not task).`,
    );
    return 0;
  }

  // Creating a note.
  if (!state.ask || state.ask.trim() === '') {
    console.log(stepLine({ page: 'note' }));
    console.log('');
    console.log('Step: note — park something USER asked YOU (context/explanation), to be');
    console.log('reported once at the end of the session. Never a decision you need FROM the');
    console.log('user — that is {"page":"question"} instead.');
    const pending = await listPendingNotes(db);
    if (pending.length > 0) {
      console.log('');
      console.log('Pending (unanswered) notes:');
      for (const n of pending) console.log(`  [${shortId(n.id)}] ${n.ask}`);
    }
    // Answered but not yet acknowledged = still on the user's board. Shown here so the page tells
    // the whole truth about what is outstanding, not only Claude's half of it.
    const onBoard = await listAnsweredUnacknowledgedNotes(db);
    if (onBoard.length > 0) {
      console.log('');
      console.log("Answered, awaiting USER's acknowledgement (still on their board):");
      for (const n of onBoard) console.log(`  [${shortId(n.id)}] ${n.ask}`);
    }
    console.log('');
    console.log(
      'Add "ask": "<what user asked>" and, if you can answer it now (preferred), "answer":',
    );
    console.log('"<your answer>" too. Optional "task": "<short-id>" for context. Re-send.');
    return 0;
  }
  let taskId: RecordId<'task'> | undefined;
  if (state.task) {
    const task = await findTaskByShortId(db, state.task.replace(/^task:/, ''));
    if (!task)
      return promptError(
        { page: 'note', ask: state.ask },
        `task "${state.task}" not found.`,
        'Check short id, or omit "task" — it is optional context only.',
        '{"help":"note"} = accumulate-and-report Claude-owed answers.',
      );
    taskId = task.id;
    // One ask, one note: a rephrased repeat of an ask already on the user's board would land as
    // a second Answers-tab entry answering the same thing (task u8alffegotos3xqovmsx).
    const open = await listOpenNotesForTask(db, task.id);
    const norm = (s: string) => s.trim().replace(/\s+/g, ' ').toLowerCase();
    const same = open.find(n => norm(n.ask) === norm(state.ask!));
    if (same || (open.length > 0 && state.confirm !== true)) {
      const sid = shortId(task.id);
      const listed = open
        .map(
          n => `[${shortId(n.id)}] ${n.answer === undefined ? 'unanswered' : 'answered'}: ${n.ask}`,
        )
        .join('\n    ');
      return promptError(
        { page: 'note', task: sid, ask: state.ask },
        same
          ? `same ask already on user's board as note [${shortId(same.id)}] — not added.`
          : `${sid} already has note(s) on user's board — not added:\n    ${listed}`,
        'Same ask reworded? Unanswered note: answer it, {"page":"note","noteId":"<id>","answer":"..."}. Answered note: already on their Answers tab, nothing to add.' +
          (same ? '' : ' Genuinely different ask? Re-send with "confirm": true.'),
        '{"help":"note"} = accumulate-and-report Claude-owed answers.',
      );
    }
  }
  const note = await insertNote(db, { ask: state.ask, answer: state.answer, task: taskId });
  console.log(
    state.answer
      ? `✓ note [${shortId(note.id)}] answered — parked for end-of-session report (not blocking, not task).`
      : `✓ note [${shortId(note.id)}] parked, unanswered. Answer later: {"page":"note","noteId":"${shortId(note.id)}","answer":"..."}`,
  );
  return 0;
}

/** Wording that marks a ruling, not a finding: "user ruling", "standing rule", "user rule". */
const RULING_WORDING = /\b(user[- ]rul(ing|e)|standing[- ]rul(ing|e))\b/i;

/** `discovery` — log a finding: onto a task's dx_notes, or standalone into the context table. */
async function runDiscovery(db: Surreal, state: StepState): Promise<number> {
  if (!state.text || state.text.trim() === '') {
    console.log(stepLine({ page: 'discovery' }));
    console.log('');
    console.log(
      'Step: discovery — add "text": "<the finding>" (optional "task": "<id>" to attach it there;',
    );
    console.log('otherwise it lands in shared context table).');
    return 0;
  }
  if (state.task) {
    const task = await findTaskByShortId(db, state.task.replace(/^task:/, ''));
    if (!task)
      return promptError(
        { page: 'discovery' },
        `task "${state.task}" not found.`,
        'Check short id. Send: {"page":"discovery","text":"..."} for shared context.',
        '{"help":"discovery"} = log findings.',
      );
    await updateTaskFields(db, task.id, {
      dx_notes: task.dx_notes ? `${task.dx_notes}\n${state.text}` : state.text,
    });
    // Same append, same table, same lane question as `enrich` — so the same notice. Task
    // 79dwh2k147trr3fbhsu6: this was the ONE dx_notes write path that skipped the call, so the
    // triage lane could drop a finding on a task somebody was executing and that worker's
    // `complete` closed clean against wording it never read. No lane check here on purpose:
    // `notifyRunningAgent` defaults `lane` to `state.role`, so a role-less or `"role":"task"`
    // discovery — the holder writing its own finding — stays silent with no branch of our own.
    await notifyRunningAgent(
      db,
      task,
      state,
      `discovery was logged on this task while you were working it: "${clampNotice(state.text)}"`,
    );
    console.log(clampVerdict(`✓ discovery noted on ${shortId(task.id)} "${orderText(task)}".`));
    return 0;
  }
  // A standing ruling filed here became a context row linked task by task and expired once
  // uncited. Rulings belong in the per-tag topic index, read by every worker on that subject.
  if (state.ruling === true || RULING_WORDING.test(state.text))
    return promptError(
      { page: 'discovery' },
      'this reads as a standing ruling, not a finding — nothing stored.',
      'File it as a standing topic rule: {"page":"topic","tag":"all-work","text":"<title>\\n<detail>","rule":"<one line>"} (or a lane/subject tag).',
      '{"page":"topic"} lists every tag. A plain finding: drop "ruling" / the ruling wording.',
    );
  const ctx = await insertContext(
    db,
    { text: state.text },
    CLI.caller === 'user' ? { author: 'user' } : {},
  );
  console.log(`✓ discovery saved to shared context (${shortId(ctx.id)}).`);
  // The id used to be printed here and NOWHERE else, so a scrolled-away receipt made the row
  // unreachable. It is now findable by its own words — say so at the one moment a writer is
  // looking, so nobody has to copy the id down.
  console.log('  Read it back: {"page":"context","query":"<a word from it>"}.');
  return 0;
}

/** `state` — set any task state, semantic words only. */
/** The criteria board, numbered, for a refusal that needs the caller to see what `ac` indexes. */
function criteriaBoard(task: TaskRecord, indent = '  '): string[] {
  const criteria = taskCriteria(task);
  return [
    `${indent}Criteria (${criteria.length}):`,
    ...criteria.map((c, i) => `${indent}  ${i + 1}. ${c}`),
  ];
}

const REJECT_HELP =
  '{"help":"reject"} = send task back to worker with unmet criteria recorded on it.';

/**
 * `reject` — the VALIDATE lane's other verdict, and the exact inverse of `complete`: one call that
 * records WHAT IS STILL MISSING per criterion and puts the task back in the pool as `open`.
 *
 * WHY IT EXISTS. USER RULING, 2026-09-17, verbatim: "if validator finds that some ACs are not
 * complete, it MUST add this to task as context and make task open, so that worker could fix
 * what's left. moving it to question is only valid if user input is genuinely needed to accomplish
 * the task." Before this page a validator that found a gap had exactly one place to put it —
 * `{"page":"question"}` — which parks the task on a human for something no human has to decide.
 * The observed cost, on the message that produced this ruling: a validator listed three verified
 * gaps and then asked the USER whether the task should stay open, when the answer was derivable
 * from its own findings. Worse, one of the three ("the fix-what-you-find prompt change was never
 * made") was simply WRONG — both `guide-worker.md` copies carry it — and a question hides a wrong
 * finding behind a human wait, where sending the task back would have had the next worker check.
 *
 * WHAT IT WRITES, and why per-AC rather than as prose. The gaps land in `task.ac_gaps` keyed by
 * the 1-based index of `taskCriteria()` — the SAME numbering `complete` takes an `acChecks` entry
 * per — so the next worker reads each gap UNDER the criterion it belongs to in the dispatch brief
 * (`acceptanceCriteria`), instead of being handed a paragraph and left to re-associate it. An
 * `enrich` note would have been the cheap version of this and is deliberately not what happens: a
 * note is background, an unmet criterion is work still owed.
 *
 * WHAT IT DOES NOT DO. It does not close, archive or mark anything done, it does not touch the
 * task's prose, and it is not a way around the completion gate in the other direction either: a
 * task whose criteria are met goes through `{"page":"complete"}`, which runs a check.
 */
async function runReject(db: Surreal, state: StepState): Promise<number> {
  const { task, error } = await resolveTask(db, state.task);
  if (!task)
    return promptError(
      { page: 'reject' },
      error ?? 'task not found.',
      'Send: {"page":"reject","task":"<short-id>","acGaps":[{"ac":1,"gap":"<what is still missing>"}]}',
      REJECT_HELP,
    );
  const sid = shortId(task.id);

  // A task nobody is working is the whole point; a task someone IS working is not this page's to
  // take. Yanking an in_progress task back to `open` under its own worker would strand that worker
  // on a claim the row no longer agrees with — the same contradiction the harness's `enforceClaim`
  // exists to end. A finding about a running task belongs in its log.
  if (task.state === 'in_progress')
    return promptError(
      { page: 'reject', task: sid },
      `${sid} is in progress — worker holds it, so there is nothing to send back yet.`,
      `Record what you found on it instead: {"page":"progress","task":"${sid}","text":"[finding] <what is missing>"}. Send it back once it reaches "validating".`,
      '{"help":"progress"} = log real work-done, for handoff.',
    );
  if (task.state === 'done' || task.state === 'archived')
    return promptError(
      { page: 'reject', task: sid },
      `${sid} is "${task.state}" — this page sends LIVE task back to worker, it does not reopen finished one.`,
      `Reopen it first if its completion was premature: {"page":"state","task":"${sid}","to":"open"} (it stamps that prior evidence is stale), then record what is missing.`,
      STATE_HELP,
    );

  const criteria = taskCriteria(task);
  const drafts = state.acGaps ?? [];
  if (drafts.length === 0)
    return promptError(
      { page: 'reject', task: sid },
      'nothing to send back — "acGaps" is what this page records, and it is empty.',
      [
        `One entry per criterion you found unmet: {"page":"reject","task":"${sid}","acGaps":[{"ac":<n>,"gap":"<what is still missing>"}]}.`,
        ...criteriaBoard(task),
        'Every criterion actually holds? Then this is not page — send completion check instead.',
      ].join('\n'),
      REJECT_HELP,
    );

  // Each entry is checked on its own and ALL the bad ones are named at once: a page answered by an
  // agent that has to re-send the whole payload should not cost one round trip per typo.
  const badIndex = drafts.filter(g => g.ac < 1 || g.ac > criteria.length);
  if (badIndex.length > 0)
    return promptError(
      { page: 'reject', task: sid },
      `"ac" must index this task's criteria (1-${criteria.length}) — got ${badIndex
        .map(g => g.ac)
        .join(', ')}.`,
      criteriaBoard(task).join('\n'),
      REJECT_HELP,
    );
  const empty = drafts.filter(g => (g.gap ?? '').trim() === '');
  if (empty.length > 0)
    return promptError(
      { page: 'reject', task: sid },
      `every entry needs "gap" — ${empty.length === 1 ? 'one entry has' : `${empty.length} entries have`} none (ac ${empty.map(g => g.ac).join(', ')}).`,
      'Say what is STILL MISSING, not that criterion failed: next worker acts on these words and cannot re-run check you did not describe. ' +
        'E.g. "gap":"write-log.test.ts has no test for triage extract/link flow, and no verdict is recorded for it".',
      REJECT_HELP,
    );

  const gaps = drafts.map(g => ({ ac: g.ac, gap: (g.gap ?? '').trim() }));
  await recordAcGaps(db, task.id, gaps);
  // A rejected criterion's recorded check is the claim the validator just overturned: left in
  // place, it seeds the next completion and the builder can finish without touching it.
  const rejected = new Set(gaps.map(g => g.ac));
  const kept = (task.ac_checks ?? []).filter(c => !rejected.has(c.ac));
  if (kept.length !== (task.ac_checks ?? []).length)
    await updateTaskFields(db, task.id, { ac_checks: kept.length > 0 ? kept : undefined });
  // The log entry is the TIMELINE half — `ac_gaps` says what is owed, the log says when and by
  // what pass it was decided, which is what a later reader of a task sent back twice needs.
  await appendWorkLog(
    db,
    task.id,
    `[validation] sent back — ${gaps.length} unmet ${gaps.length === 1 ? 'criterion' : 'criteria'}: ${gaps
      .map(g => `AC${g.ac} ${g.gap}`)
      .join(' · ')}${state.reason ? ` — ${state.reason}` : ''}`,
  );
  await setTaskState(db, task.id, 'open');

  console.log(stepLine({ page: 'reject', task: sid }));
  console.log('');
  console.log(
    clampVerdict(
      `✓ ${sid} "${orderText(task)}" → open — ${gaps.length} unmet ${gaps.length === 1 ? 'criterion' : 'criteria'} recorded on it.`,
    ),
  );
  for (const [i, c] of criteria.entries()) {
    const mine = gaps.filter(g => g.ac === i + 1);
    console.log(`  ${i + 1}. ${c}`);
    for (const g of mine) console.log(`     ✗ ${g.gap}`);
  }
  console.log('');
  console.log(
    'Next worker reads these under their criteria on dispatch brief. Nothing was asked of user.',
  );
  return 0;
}

/**
 * THE USER CLOSES A TASK THEMSELVES — `{"page":"state","to":"done","fromUser":true}`, and nothing
 * else reaches this function.
 *
 * WHAT IT IS NOT: a cheaper `complete`. No check is run, no evidence is quoted and no criterion is
 * verified here, because the caller is not claiming any of those things — they are ruling that the
 * work is finished. So the one thing this must never do is leave a row a later reader mistakes for
 * a validated completion: the stamp it writes says, in words, that nothing was checked and who
 * decided. `lastVerificationStamp` reads dx_notes, so that sentence is what `complete`'s
 * already-done refusal and every receipt that quotes a task's verification will print back.
 *
 * It lands on `done` and not `validating`: a validator exists to re-check a WORKER's claim, and
 * there is no claim here to re-check. The one gate it keeps is the one that would LOSE something:
 * an unanswered question, on the task or any subtask, is a decision the user was about to make.
 * Unfinished subtasks are finished with it (msg x294ur8hy8qk3do9dtji), each stamped the same way.
 *
 * `completeTask`, never a bare `setTaskState`: closing a blocker has to strip it out of every
 * dependent's `blocked_by` and tick the archive countdowns, exactly as a worker's completion does.
 */
const USER_FINISH_STAMP =
  'Verified: NOT VERIFIED HERE — the USER marked this finished from the dashboard. ' +
  'No check was executed and no acceptance criterion was verified by this completion; ' +
  "it is the user's own ruling that the work is done.";

/**
 * A TASK THE USER CLOSED STAYS CLOSED TO AGENTS. The board's Finish works on a row a worker is
 * still running (user message eilx7yzoamo39sj8d801: "I must be able to mark task done even if it's
 * being worked on"): the row lands on `done`, the lane's `enforceClaim` stops the worker, and in
 * the seconds before it exits that worker may still send `start` or `state` on the task it was
 * given — each of which used to move the row straight back off `done`. So an AGENT may not move a
 * task whose latest verification stamp is the user's own ruling; the board's Reopen (the host,
 * never an agent) is the way back. Other agent writes (`progress`, `handoff`, …) leave the state
 * alone and stay allowed.
 */
function userClosedRefusal(task: TaskRecord, echo: Record<string, unknown>): null | number {
  if (CLI.caller !== 'agent' || task.state !== 'done') return null;
  const notes = task.dx_notes ?? '';
  if (!notes.slice(notes.lastIndexOf('Verified: ')).startsWith(USER_FINISH_STAMP)) return null;
  const sid = shortId(task.id);
  return promptError(
    echo,
    `${sid} "${orderText(task)}" was marked done by the user — an agent cannot move it off done.`,
    'Stop work on it and return. Only the user can reopen it, from the board.',
    STATE_HELP,
  );
}

async function runUserFinish(db: Surreal, task: TaskRecord, sid: string): Promise<number> {
  if ((CLOSED_STATES as readonly TaskState[]).includes(task.state))
    return promptError(
      { page: 'state', task: sid, to: 'done' },
      `${sid} is already [${task.state}] — there is nothing to finish.`,
      `Bring it back first if that is what you meant: {"page":"state","task":"${sid}","to":"open"}.`,
      STATE_HELP,
    );
  const openQuestions = (task.questions ?? []).filter(isUnresolved).length;
  if (openQuestions > 0)
    return promptError(
      { page: 'state', task: sid, to: 'done' },
      `${sid} has ${openQuestions} unanswered question(s) — closing it would lose the decision they are waiting on.`,
      `Answer them first: {"page":"answer","task":"${sid}","question":"<id>","answer":"<your words>"} — on the board, that is the Questions tab.`,
      STATE_HELP,
    );
  // USER RULING (msg x294ur8hy8qk3do9dtji): finishing a task finishes its whole subtree. Only a
  // question still blocks it — anywhere below, it is a decision the close would lose.
  const unfinished = (await getDescendants(db, task.id)).filter(
    d => !(CLOSED_STATES as readonly TaskState[]).includes(d.state),
  );
  const asking = unfinished.filter(d => (d.questions ?? []).some(isUnresolved));
  if (asking.length > 0)
    return promptError(
      { page: 'state', task: sid, to: 'done' },
      `${sid} has ${asking.length} subtask(s) with unanswered questions: ` +
        asking.map(d => `${shortId(d.id)} "${orderText(d)}"`).join(', ') +
        '.',
      'Answer them first — on the board, that is the Questions tab. Finishing the parent finishes every subtask under it.',
      STATE_HELP,
    );

  const stamp = USER_FINISH_STAMP;
  // Deepest first: `getDescendants` lists a node before its own subtree, so the reverse closes
  // every child before its parent and `completeTask`'s children gate holds at each step.
  for (const d of [...unfinished].reverse()) {
    await completeTask(db, d.id, { landDone: true });
    await updateTaskFields(db, d.id, {
      dx_notes: d.dx_notes ? `${d.dx_notes}\n${stamp}` : stamp,
      ...(d.pending_review ? { pending_review: undefined } : {}),
    });
    await appendWorkLog(db, d.id, `[user] marked done with its parent ${sid} — ${stamp}`);
    if (d.state === 'in_progress')
      emitTaskNotification(shortId(d.id), 'stopped', `The user marked task "${orderText(d)}" done`);
  }
  const { unblocked, expiring } = await completeTask(db, task.id, { landDone: true });
  await updateTaskFields(db, task.id, {
    dx_notes: task.dx_notes ? `${task.dx_notes}\n${stamp}` : stamp,
    ...(task.pending_review ? { pending_review: undefined } : {}),
  });
  await appendWorkLog(db, task.id, `[user] marked done from the dashboard — ${stamp}`);
  emitTaskNotification(sid, 'stopped', `The user marked task "${orderText(task)}" done`);

  console.log(stepLine({ page: 'state', task: sid, to: 'done', fromUser: true }));
  console.log(
    clampVerdict(
      `\u2713 ${sid} "${orderText(task)}" \u2192 done \u2014 the user's ruling, unchecked.`,
    ),
  );
  if (unfinished.length > 0) console.log(`${unfinished.length} subtask(s) marked done with it.`);
  if (unblocked.length > 0) {
    console.log('');
    console.log(`${unblocked.length} task(s) unblocked — they waited only on ${sid}:`);
    for (const t of unblocked) console.log(`  ${shortId(t.id)}  "${orderText(t)}"`);
  }
  if (expiring.length > 0) {
    console.log('');
    console.log(`${expiring.length} archived/context row(s) reached the end of their countdown.`);
  }
  return 0;
}

async function runState(db: Surreal, state: StepState): Promise<number> {
  const { task, error } = await resolveTask(db, state.task);
  if (!task)
    return promptError(
      { page: 'state' },
      error ?? 'task not found.',
      'Send: {"page":"state","task":"<short-id>","to":"<new-state>"}',
      STATE_HELP,
    );
  const sid = shortId(task.id);
  if (!state.to || !(state.to in TO_STATE)) {
    return promptError(
      { page: 'state', task: sid },
      `"to" must be one of: ${SETTABLE_STATES.map(word => `"${word}"`).join(', ')} (got ${
        state.to === undefined ? 'nothing' : `"${state.to}"`
      }).`,
      'Add the correct "to" value to the request.',
      STATE_HELP,
    );
  }
  // The completion gate is not optional, and it lives on ONE page. Flipping the word here closed
  // tasks with no evidence, no executed check and no per-AC verification — the exact drift the
  // user reported (msg bgzviu86, verbatim: "We got very many tasks marked as done, while they were
  // not ... marking a task done when it is not, is a no-go"). REFUSED and redirected, never
  // silently re-routed: naming the right page is the pattern every other guard here uses, and a
  // caller that lands on `complete` gets the criteria board it actually has to answer.
  //
  // ONE EXCEPTION, and it is not a loophole in that gate — it is the person the gate answers to.
  // `"fromUser": true` says the call came from the USER's own hand on the dashboard (the same flag
  // `enrich` uses for the host's writes, and the host is its only sender). The criteria are
  // written FOR the user; when they say a piece of work is finished, there is no second opinion to
  // gather and nothing for a validator to re-check. An AGENT still gets the refusal below, word
  // for word, because a worker's own word is exactly what the gate distrusts. What the escape may
  // NOT do is make the two look alike afterwards: a user completion carries no executed check and
  // no per-AC result, so `runUserFinish` writes that down on the task in as many words.
  const userClosed = userClosedRefusal(task, { page: 'state', task: sid });
  if (userClosed !== null) return userClosed;
  if (state.to === 'done') {
    if (state.fromUser === true) return runUserFinish(db, task, sid);
    return promptError(
      { page: 'state', task: sid },
      `${sid} cannot be marked done from here — this page writes a state word and verifies nothing.`,
      `Close it through the gate: {"page":"complete","task":"${sid}","evidence":"<what you verified>","check":"<shell cmd, exit 0 = done>"} — it runs the check and refuses a non-zero exit.` +
        ` Not actually finished? park it instead: {"page":"state","task":"${sid}","to":"open"} or "archive".`,
      '{"help":"complete"} = finish task with evidence + check + per-AC verification.',
    );
  }
  // Reopening a done task for rework is legitimate — you may discover its completion was premature
  // or (2026-07-07) faked. It used to be blocked outright, which trapped such tasks as permanently
  // "done". Re-completion is now protected by the executed-check gate (runComplete), so reopening
  // is safe; we just stamp an audit note so the stale "Verified:" evidence isn't mistaken as current.
  // `validating` counts as reopening too: a task waiting on its independent re-check carries the
  // SAME stale "Verified:" evidence and the same per-AC claims a done one does, and sending it back
  // to open is the same decision — that the completion was premature.
  const reopening = (task.state === 'done' || task.state === 'validating') && state.to === 'open';
  // One at a time is a BAN, not a warning — and it has to hold on every page that can set
  // in_progress, or `start`'s refusal is one {"page":"state","to":"in-progress"} away from being
  // walked around. Re-sending it on the task already in progress stays idempotent; pausing the
  // active one mid-flight is `interrupt`'s job.
  if (state.to === 'in-progress') {
    if (hasOpenQuestion(task)) return parkedRefusal({ page: 'state', task: sid }, sid);
    const active = await activeTask(db);
    // Same reap `start` applies, asked of the same helper — otherwise this page would still refuse
    // over a dead holder that `start` has been taught to release. A target already in progress
    // opens no second front, as in `start`.
    if (
      active &&
      shortId(active.id) !== sid &&
      task.state !== 'in_progress' &&
      !(await reapStaleHolder(db, active))
    )
      return promptError(
        { page: 'state', task: sid },
        clampVerdict(
          `${shortId(active.id)} "${orderText(active)}" is already in-progress — one task at a time.`,
        ),
        `Finish it ({"page":"complete","task":"${shortId(active.id)}",...}) or set it aside: {"page":"interrupt","task":"${sid}"}.`,
        '{"help":"start"} = one task, one subagent, one at a time.',
      );

    // The same two bans `start` applies — asked of the SAME helpers, so the pages cannot drift
    // apart. Precedence was the half this page was missing: a task `start` refuses as outranked
    // reached `in_progress` through here, which is the walk-around the comment above forbids.
    const outrankedBy = await precedenceRefusal(
      db,
      task,
      'state',
      state.role ? { role: state.role } : {},
    );
    if (outrankedBy !== null) return outrankedBy;
    const unstartable = await claimRefusal(db, task, { page: 'state', task: sid });
    if (unstartable !== null) return unstartable;
  }
  await setTaskState(db, task.id, TO_STATE[state.to]);
  console.log(stepLine({ page: 'state', task: sid, to: state.to }));
  // USER RULING (msg x294ur8hy8qk3do9dtji): discarding a task discards its whole subtree. A done
  // subtask stays done — it is finished work, not part of what was thrown away.
  const discarded: TaskRecord[] = [];
  if (TO_STATE[state.to] === 'archived') {
    for (const d of await getDescendants(db, task.id)) {
      if ((CLOSED_STATES as readonly TaskState[]).includes(d.state)) continue;
      await setTaskState(db, d.id, 'archived');
      await appendWorkLog(db, d.id, `discarded with its parent ${sid}`);
      if (d.state === 'in_progress')
        emitTaskNotification(
          shortId(d.id),
          'stopped',
          `Agent stopped on task "${orderText(d)}" (parent ${sid} discarded)`,
        );
      discarded.push(d);
    }
  }
  if (reopening) {
    const note = 'Reopened for rework — prior completion evidence is stale; re-verify via check.';
    await updateTaskFields(db, task.id, {
      dx_notes: task.dx_notes ? `${task.dx_notes}\n${note}` : note,
      // Reopening says the prior DONE verdict was wrong; its per-AC checks were the claims of that
      // verdict and must not survive it — without this a reopen could be re-completed on checks
      // that predate the decision to rework (see TaskRecord.ac_checks).
      ac_checks: undefined,
    });
  }
  // Emit notifications for state transitions involving in_progress
  if (task.state !== 'in_progress' && state.to === 'in-progress') {
    emitTaskNotification(sid, 'started', `Agent started on task "${orderText(task)}"`);
  } else if (task.state === 'in_progress' && state.to !== 'in-progress') {
    // No `done` arm: this page refuses that word, so the only way out of in_progress here is a
    // move to another open/parked/archived state.
    emitTaskNotification(
      sid,
      'stopped',
      `Agent stopped on task "${orderText(task)}" (moved to ${state.to})`,
    );
  }
  console.log(clampVerdict(`✓ ${sid} "${orderText(task)}" → ${state.to}.`));
  if (discarded.length > 0) {
    console.log(`${discarded.length} subtask(s) discarded with it:`);
    for (const d of discarded) console.log(`  ${shortId(d.id)}  "${orderText(d)}"`);
  }
  // No otherInProgress warning here: the guard above refuses that case outright, so a second
  // in-progress task can no longer be reached through this page.
  return 0;
}

/** `session-status` — check if safe to exit (no non-done tasks). */
async function runSessionStatus(db: Surreal, _state: StepState): Promise<number> {
  const status = await getSessionExitStatus(db);
  const states = await effectiveStatesFor(db, status.tasks);
  console.log(stepLine({ page: 'session-status' }));
  console.log('');
  if (status.canExit) {
    console.log('✓ Safe to exit: all guide-cli tasks are complete.');
    return 0;
  }
  console.log('⚠ Session exit blocked: non-done tasks exist.');
  console.log(`Open: ${status.openCount}, In-progress: ${status.inProgressCount}`);
  console.log('');
  if (status.tasks.length > 0) {
    console.log('Pending tasks:');
    for (const t of status.tasks) {
      console.log(taskRowFrom(t, states));
    }
    if (status.openCount + status.inProgressCount > 10) {
      console.log(`  … and ${status.openCount + status.inProgressCount - 10} more.`);
    }
  }
  console.log('');
  console.log('Complete all tasks or set them to done/archived before exit.');
  return 1; // Exit with error to block session exit
}

/** `extend` — add one subtask under a task. */
async function runExtend(db: Surreal, state: StepState): Promise<number> {
  const { task, error } = await resolveTask(db, state.task);
  if (!task)
    return promptError(
      { page: 'extend' },
      error ?? 'task not found.',
      'Send: {"page":"extend","task":"<short-id>","ask":"...","verify":"..."}',
      '{"help":"extend"} = add verify criterion.',
    );
  const sid = shortId(task.id);
  if (!state.ask || !state.verify) {
    console.log(stepLine({ page: 'extend', task: sid }));
    console.log('');
    console.log(clampVerdict(`Step: extend — add subtask under ${sid} "${orderText(task)}".`));
    console.log(
      'Add "ask": "<the subtask>", "verify": "<done-when>" (optional "summary"; "finding": true when it is a finding) and re-send. Separate each independently checkable outcome in "verify" with ";" — each becomes its own criterion — or send them as "acs": ["...", "..."].',
    );
    return 0;
  }
  const summaryRefused = summaryRefusal({ page: 'extend', task: sid }, state.summary, {
    field: 'ask',
    text: state.ask,
  });
  if (summaryRefused !== undefined) return summaryRefused;
  // Criteria are recorded at filing, one per outcome: explicit "acs" when sent, else the done-when's
  // clauses when it names more than one. Stored, not left to the `taskCriteria` fallback, so a
  // later `revise` "acs" APPENDS to them instead of replacing the whole done-when as the criterion.
  const sentAcs = (state.acs ?? []).map(a => a.trim()).filter(a => a !== '');
  const vagueSent = unprovableAcRefusal({ page: 'extend', task: sid }, sentAcs);
  if (vagueSent !== undefined) return vagueSent;
  const clauses = splitDoneWhen(state.verify);
  const acs = sentAcs.length > 0 ? sentAcs : clauses.length > 1 ? clauses : undefined;
  const created = await insertTask(db, {
    title: state.ask,
    summary: state.summary ?? state.ask,
    verify: state.verify,
    parent: task.id,
    ...(acs ? { acs } : {}),
    ...(state.finding ? { finding: true } : {}),
  });
  await notifyRunningAgent(
    db,
    task,
    state,
    `${shortId(created.id)} "${orderText(created)}" was added under this task while you were working it — done-when: ${created.verify}`,
  );
  console.log(
    clampVerdict(
      `✓ extended ${sid} with ${state.finding ? 'finding ' : ''}${shortId(created.id)} "${orderText(created)}".`,
    ),
  );
  // THE hand-back that matters: filing children here is what a lane worker does instead of spawning
  // subagents, so this is the end of its round (see `subagentDispatchBlock`). Gated the way
  // `split`'s is not, because extend is ALSO how a third party adds a subtask to a task someone else
  // is actively working (that is what `notifyRunningAgent` above is for), and releasing the claim
  // out from under that worker would be a different bug. A harness lane worker only ever extends
  // the one task it holds, so the role is the safe signal.
  if (harnessRole() && task.state === 'in_progress') console.log(await handBackToPool(db, task));
  return 0;
}

/** The only fields a `revise` may write, in receipt order. Narrower than `keyof TaskRecord` on
 *  purpose: the echo interpolates `fields[key]`, and over the full key union that includes
 *  `RecordId`/`questions[]` values, which stringify as `[object Object]`. */
const REVISE_FIELDS = ['verify', 'title', 'summary', 'tags'] as const;
type ReviseField = (typeof REVISE_FIELDS)[number];

/** Stored `TaskRecord.title` is the task BODY; every revise line says so, so the receipt cannot
 *  teach the name that caused the loss. */
function reviseFieldLabel(key: ReviseField): string {
  return key === 'title' ? 'body' : key;
}

/** How much stored body a revise may drop before it needs `"confirm": true`. Tuned to the real
 *  incident (a ~700-word body replaced by one line) and to leave ordinary rewording alone: short
 *  bodies are never guarded (there is nothing to lose), and a replacement has to collapse to under
 *  a quarter of the stored length to trip it. */
const BODY_GUARD_MIN_CHARS = 400;
const BODY_GUARD_RATIO = 0.25;

function shrinksBody(stored: string, replacement: string): boolean {
  return (
    stored.length >= BODY_GUARD_MIN_CHARS && replacement.length < stored.length * BODY_GUARD_RATIO
  );
}

/**
 * `revise` — rewrite a task's done-when (`verify`), body, summary, and/or tags WITHOUT starting
 * it.
 *
 * The replacement field is `body`, NOT `title`: what is stored is the multi-paragraph text every
 * page prints as the task's identity, carrying the reproduction detail. Calling it `title` cost a
 * real body on 2026-09-01 (task t26bx0apwqtlwveq4io9) — a caller sent a genuine one-line heading,
 * ~700 words of file:line evidence were overwritten with that line, and the receipt said success.
 * Two guards, deliberately complementary: the name states what the field IS (`title` still works
 * as a deprecated alias, but never silently — every use is warned in the receipt), and
 * `shrinkGuard` refuses a replacement that collapses a long stored body unless the caller sends
 * `"confirm": true`, the same confirm-before-destroying shape `delete-context` uses. Nothing is
 * written on the unconfirmed call — not the body, not the fields sent alongside it — and the
 * refusal prints the stored text in full, because no page in the protocol reads a task's history
 * and there is no undo.
 *
 * Acceptance criteria are the one field with two directions here, because they are the one field
 * with two hazards. `acs` APPENDS (a task triaged out of a message must never lose that message's
 * demands to someone else's addition); `acDrops` REMOVES by 1-based index, the way every other AC
 * field addresses criteria. Removal exists because append-only made the OPPOSITE mistake
 * unrecoverable: a scope merged onto the wrong task could not be un-merged by any supported call,
 * and the only route left was a direct `updateTaskFields` bypass — no receipt, no write-log entry,
 * no confirm (q34ubbhhnhx31r2w4rjz). It is gated exactly like the body guard above: the refusal
 * QUOTES every criterion it would drop and what would remain, and writes nothing until
 * `"confirm": true`, because there is no undo and no page reads a task's criteria back once gone.
 * `acs` and `acDrops` in one call are refused — the indices address the list as stored.
 *
 * The only way to correct a verify used to be `start`'s side effect, which is undiscoverable
 * (workers reported "there is no page to rewrite a task's verify field") and which starts the
 * task as the price of the repair. Corrupted or simply wrong done-whens have to be fixable from
 * outside the task, by whoever noticed — this page is that route, and it never changes state.
 *
 * Also the deliberate answer to "should adding an AC regenerate title/summary/tags?" (msg
 * xi6v2q1nfykjzfx3uz6r): guide-cli has no model inside it to judge whether new wording still
 * fits, so it never rewrites those fields itself — only a caller who can read the new AC and
 * form a judgment can. What guide-cli DOES do is (a) nudge that judgment at every AC-add site
 * (see the "title/summary/tags may be stale" notes in `runTriage`) and (b) give that judgment
 * somewhere safe to land: this page, which writes ANY subset of {verify, title, summary, tags}
 * in one call. `updateTaskFields` recomputes the embedding automatically whenever title/summary/
 * tags change (see `db/tasks.ts`), so a revise that touches wording is also the embedding-regen
 * path — no separate step needed. See {"help":"contract"} for the acs-vs-context split this
 * rests on.
 *
 * It never guesses a target: the task is named or nothing is written. That is the same rule that
 * keeps a field from landing on the wrong task in the first place. Only the fields actually sent
 * change; everything else on the task is untouched.
 */
async function runRevise(db: Surreal, state: StepState): Promise<number> {
  if (!state.task)
    return promptError(
      { page: 'revise' },
      'no task specified.',
      'Send: {"page":"revise","task":"<short-id>","verify":"<done-when>"} (or "body"/"summary"/"tags") — revise never guesses target.',
      '{"help":"revise"} = rewrite done-when/body/summary/tags without starting task.',
    );
  const task = await findTaskByShortId(db, state.task.replace(/^task:/, ''));
  if (!task)
    return promptError(
      { page: 'revise' },
      `task "${state.task}" not found.`,
      'Check short id and re-send.',
      '{"help":"revise"} = rewrite done-when/body/summary/tags without starting task.',
    );
  const sid = shortId(task.id);
  const tagsInput = state.tags !== undefined ? normalizeList(state.tags) : undefined;
  // An `acs` send is APPENDED, never a replacement (see `TaskRecord.acs` / `appendAcToTask`): a
  // task triaged out of a message must keep that message's criteria even when someone adds one.
  // This is the write path a CAPTURED task has — it has no message, so triage's `acs` can never
  // reach it, and without this it would face the completion gate with nothing to be checked
  // against.
  const acsInput =
    state.acs !== undefined ? state.acs.map(a => a.trim()).filter(a => a !== '') : undefined;
  if (acsInput !== undefined) {
    const vague = unprovableAcRefusal({ page: 'revise', task: sid }, acsInput);
    if (vague !== undefined) return vague;
  }
  // …with ONE exception, and it is the inverse operation, never a silent one: `acDrops` REMOVES
  // criteria by 1-based index. Append-only left a mis-merged scope unrecoverable by any supported
  // call, so the only route was a direct `updateTaskFields` bypass — unaudited, unlogged and
  // unconfirmed (q34ubbhhnhx31r2w4rjz). Dropping goes through the gate below instead: it names
  // every criterion it would remove and writes nothing until the caller confirms.
  const dropsInput =
    state.acDrops !== undefined ? [...new Set(state.acDrops)].sort((a, b) => a - b) : undefined;
  // `body` is the honest name; `title` is the deprecated alias that caused the loss. `body` wins
  // if both are sent, so a caller migrating cannot half-migrate into an ambiguous call.
  const summaryRefused = summaryRefusal({ page: 'revise', task: sid }, state.summary);
  if (summaryRefused !== undefined) return summaryRefused;
  const bodyInput = state.body ?? state.title;
  const viaAlias = state.body === undefined && state.title !== undefined;
  const fields: Partial<TaskRecord> = {};
  if (state.verify !== undefined && state.verify.trim() !== '') fields.verify = state.verify;
  if (bodyInput !== undefined && bodyInput.trim() !== '') fields.title = bodyInput;
  if (state.summary !== undefined && state.summary.trim() !== '') fields.summary = state.summary;
  if (tagsInput !== undefined && tagsInput.length > 0) fields.tags = tagsInput;
  const changed = REVISE_FIELDS.filter(key => key in fields);
  const storedAcs = task.acs ?? [];
  const newAcs = (acsInput ?? []).filter(a => !storedAcs.some(e => acKey(e) === acKey(a)));
  if (changed.length === 0 && acsInput === undefined && dropsInput === undefined) {
    // Shown before anything is replaced: a repair is judged against the text that is actually
    // stored, not against what the caller remembers.
    console.log(stepLine({ page: 'revise', task: sid }));
    console.log('');
    console.log(`Step: revise — ${sid} as stored:`);
    console.log(`  verify:  ${task.verify ?? '(none set)'}`);
    // RAW, not orderText: this is the field under revision quoted back in full — a caller cannot
    // judge a replacement body against a 100-character elision of the one it would overwrite.
    console.log(`  body:    ${task.title}`);
    console.log(`  summary: ${task.summary}`);
    console.log(`  tags:    ${task.tags.length > 0 ? task.tags.join(', ') : '(none)'}`);
    console.log(
      `  acs:     ${storedAcs.length > 0 ? storedAcs.map((a, i) => `${i + 1}. ${a}`).join(' | ') : '(none — completion gate has nothing to check this task against)'}`,
    );
    console.log(
      `Replace any subset: {"page":"revise","task":"${sid}","verify":"<done-when: named artifact + evidence>","body":"<the task's full multi-paragraph text, not heading>","summary":"...","tags":["..."]}. Send only field(s) you want to change. This page never starts task and never touches others.`,
    );
    console.log(
      `Add acceptance criteria (APPENDED, never replaced by add — this is the only AC write path for task with no message): {"page":"revise","task":"${sid}","acs":["<AC 1>","<AC 2>"]}.`,
    );
    console.log(
      `Remove one by its number above (un-merge path — nothing is written until you confirm, and refusal quotes what it would drop): {"page":"revise","task":"${sid}","acDrops":[2],"confirm":true}.`,
    );
    return 0;
  }
  // ── The AC-removal gate ───────────────────────────────────────────────────────────────────
  // Indices address the list AS STORED, so an append riding along in the same call would make the
  // numbers mean one thing before it and another after. Refused rather than ordered by fiat.
  if (dropsInput !== undefined && acsInput !== undefined)
    return promptError(
      { page: 'revise', task: sid },
      '"acDrops" and "acs" in one call — indices address list AS STORED, so append beside them has no unambiguous meaning.',
      'Send drop first, read renumbered board with {"page":"show"}, then append.',
      '{"help":"revise"} = AC write paths and what each one addresses.',
    );
  const dropIndices = new Set(dropsInput ?? []);
  if (dropsInput !== undefined) {
    if (storedAcs.length === 0)
      return promptError(
        { page: 'revise', task: sid, acDrops: dropsInput },
        `${sid} has no acceptance criteria to drop.`,
        'Nothing was written. Add criteria with "acs" first, or drop nothing.',
        '{"help":"revise"} = AC write paths and what each one addresses.',
      );
    const outOfRange = dropsInput.filter(n => n > storedAcs.length);
    if (outOfRange.length > 0)
      return promptError(
        { page: 'revise', task: sid, acDrops: dropsInput },
        `no criterion ${outOfRange.join(', ')} on ${sid} — it has ${storedAcs.length}, numbered 1..${storedAcs.length}.`,
        `Nothing was written. Stored criteria are: ${storedAcs.map((a, i) => `${i + 1}. ${a}`).join(' | ')}`,
        '{"help":"revise"} = AC write paths and what each one addresses.',
      );
    // Announce before the write, same as every other confirm gate: what a removal destroys is the
    // WORDING, and no page in this protocol reads a task's history back, so this print is the only
    // copy the caller will ever see again.
    if (state.confirm !== true) {
      const dropping = storedAcs.filter((_, i) => dropIndices.has(i + 1));
      const keeping = storedAcs.filter((_, i) => !dropIndices.has(i + 1));
      console.log(stepLine({ page: 'revise', task: sid, acDrops: dropsInput }));
      console.log('');
      console.log(
        `Step: confirm — this would DROP ${dropping.length} of ${sid}'s ${storedAcs.length} acceptance criteri${storedAcs.length === 1 ? 'on' : 'a'}, and nothing has been written yet.`,
      );
      console.log('  Dropping — completion gate will no longer check these, and there is no undo:');
      for (const n of dropsInput) console.log(`    ${n}. "${storedAcs[n - 1] ?? ''}"`);
      console.log(
        `  Keeping: ${keeping.length > 0 ? keeping.map((a, i) => `${i + 1}. ${a}`).join(' | ') : '(none — completion gate would have nothing to check this task against)'}`,
      );
      console.log(
        'Add "confirm":true to drop them. If criteria belong on ANOTHER task, put them there FIRST ({"page":"revise","task":"<other>","acs":[...]}) — dropped wording ends up on NO task, tracked nowhere.',
      );
      console.log(resendLine({ page: 'revise', task: sid, acDrops: dropsInput, confirm: true }));
      return 0;
    }
  }
  // Confirm-before-destroying, the shape `delete-context` established: a replacement that
  // collapses a long stored body is far more often a caller who thought this field was a
  // one-line heading than a deliberate rewrite, so refuse the whole call — including the fields
  // riding along with it — until it says so. The stored text is printed in FULL because nothing
  // in the protocol can read it back afterwards.
  if (
    fields.title !== undefined &&
    state.confirm !== true &&
    shrinksBody(task.title, fields.title)
  ) {
    console.log(
      stepLine({
        page: 'revise',
        task: sid,
        ...(state.verify !== undefined ? { verify: state.verify } : {}),
        body: fields.title,
        ...(state.summary !== undefined ? { summary: state.summary } : {}),
        ...(tagsInput !== undefined ? { tags: tagsInput } : {}),
        ...(acsInput !== undefined ? { acs: acsInput } : {}),
        ...(dropsInput !== undefined ? { acDrops: dropsInput } : {}),
      }),
    );
    console.log('');
    console.log(
      `Step: confirm — this would replace ${sid}'s BODY (${task.title.length} chars) with ${fields.title.length} chars, and nothing has been written yet.`,
    );
    console.log(
      '  "body" is task\'s whole multi-paragraph text — reproduction detail every page prints — NOT one-line heading. If you meant heading, there is no field for one: drop it.',
    );
    console.log(
      "  Stored body, in full — the only copy, since no page in protocol reads task's history and there is no undo:",
    );
    // Both RAW, not orderText: the gate exists to show the text whose LOSS is being approved, so
    // clamping either half would hide exactly what the caller is being asked about.
    console.log(`  ${task.title}`);
    console.log(`  Your replacement: ${fields.title}`);
    console.log('Add "confirm":true to replace it, or re-send without body field to keep it.');
    console.log(
      resendLine({
        page: 'revise',
        task: sid,
        ...(state.verify !== undefined ? { verify: state.verify } : {}),
        body: fields.title,
        ...(state.summary !== undefined ? { summary: state.summary } : {}),
        ...(tagsInput !== undefined ? { tags: tagsInput } : {}),
        ...(acsInput !== undefined ? { acs: acsInput } : {}),
        ...(dropsInput !== undefined ? { acDrops: dropsInput } : {}),
        confirm: true,
      }),
    );
    return 0;
  }
  const before: Record<string, string> = {
    verify: task.verify ?? '(none set)',
    title: task.title,
    summary: task.summary,
    tags: task.tags.join(', '),
  };
  if (changed.length > 0) await updateTaskFields(db, task.id, fields);
  // One `appendAcToTask` per new criterion — it dedupes server-side and re-embeds from the
  // resulting full text, so a widened task stays findable by what it now promises.
  for (const ac of newAcs) await appendAcToTask(db, task.id, ac);
  // The removal itself: one `updateTaskFields` with the REDUCED list, which re-embeds from the
  // resulting text (see `db/tasks.ts`) so a narrowed task stops being found by what it no longer
  // promises, and lands in the actor's write log like every other mutating call (`withWriteLog`).
  const dropped =
    dropsInput === undefined ? [] : storedAcs.filter((_, i) => dropIndices.has(i + 1));
  const kept = storedAcs.filter((_, i) => !dropIndices.has(i + 1));
  if (dropped.length > 0) await updateTaskFields(db, task.id, { acs: kept });
  // A rewritten ask is written against the code as it is now, so its premise is confirmed now, and
  // the files read for it join the list the premise check watches.
  const files = normalizeFiles(stepProjectRoot(), [...task.files, ...(state.files ?? [])]);
  if (
    changed.length > 0 ||
    newAcs.length > 0 ||
    dropped.length > 0 ||
    files.length > task.files.length
  )
    await updateTaskFields(db, task.id, {
      premise_at: Date.now(),
      ...(files.length > task.files.length ? { files } : {}),
    });
  // USER RULING, 2026-11-09 (rkmwkz7xpw7vee67lfv5): a widened scope written onto a finished task
  // stayed "done", so it was never worked and nothing said so. New scope reopens it, with the same
  // stale-evidence stamp `runState` writes; summary and tags are cosmetic and leave it finished.
  const scopeChanged =
    fields.verify !== undefined || fields.title !== undefined || newAcs.length > 0;
  const reopened = scopeChanged && (task.state === 'done' || task.state === 'validating');
  if (reopened) {
    await setTaskState(db, task.id, 'open');
    const note =
      'Reopened by revise — scope changed after completion; prior evidence is stale, re-verify via check.';
    await updateTaskFields(db, task.id, {
      dx_notes: task.dx_notes ? `${task.dx_notes}\n${note}` : note,
      ac_checks: undefined,
    });
    await appendWorkLog(db, task.id, note);
  }
  const touched = [
    ...changed.map(reviseFieldLabel),
    ...(newAcs.length > 0 || dropped.length > 0 ? ['acs'] : []),
  ];
  if (touched.length > 0)
    await notifyRunningAgent(
      db,
      task,
      state,
      `this task was revised while you were working it (${touched.join(', ')} changed) — re-read it before continuing.`,
    );
  console.log(stepLine({ page: 'revise', task: sid }));
  console.log('');
  console.log(
    // The POST-write values: this receipt names the row as it now stands, so a call that replaced
    // the summary must be named by the NEW one. `fields` holds only what changed, hence the
    // fallbacks to the stored pair.
    clampVerdict(
      `✓ revised ${sid} "${orderText({ summary: fields.summary ?? task.summary, title: fields.title ?? task.title })}" — ${touched.length > 0 ? `${touched.join(', ')} updated` : 'nothing changed'}:`,
    ),
  );
  for (const key of changed) {
    const after = key === 'tags' ? (fields.tags ?? []).join(', ') : (fields[key] ?? '');
    console.log(`  ${reviseFieldLabel(key)}: ${before[key]}  →  ${after}`);
  }
  if (acsInput !== undefined) {
    const already = acsInput.length - newAcs.length;
    console.log(
      `  acs: ${storedAcs.length} → ${storedAcs.length + newAcs.length}${already > 0 ? ` (${already} already on task, appended nothing)` : ''} — completion gate now checks each one:`,
    );
    for (const [i, ac] of [...storedAcs, ...newAcs].entries()) console.log(`    ${i + 1}. ${ac}`);
    // USER ASK (msg xi6v2q1nfykjzfx3uz6r): new criteria can widen what the task is about, so the
    // heading and tags written before them may no longer fit — prompt, never rewrite silently.
    if (newAcs.length > 0 && fields.summary === undefined && fields.tags === undefined)
      console.log(
        `  New ACs may widen task: check summary "${task.summary}" and tags [${task.tags.join(', ')}] still fit. Not? Re-send {"page":"revise","task":"${sid}","summary":"<~10 words>","tags":["..."]}. ACs = what completion verifies; extra context goes to "body" or enrich, not acs.`,
      );
  }
  if (dropsInput !== undefined) {
    console.log(
      `  acs: ${storedAcs.length} → ${kept.length} — DROPPED ${dropped.length}, which completion gate no longer checks:`,
    );
    for (const [i, ac] of dropped.entries()) console.log(`    dropped ${dropsInput[i]}. "${ac}"`);
    console.log(
      `  Remaining: ${kept.length > 0 ? kept.map((a, i) => `${i + 1}. ${a}`).join(' | ') : '(none — completion gate has nothing to check this task against)'}`,
    );
  }
  if (viaAlias)
    console.log(
      '  Note: "title" is deprecated alias — what you replaced is task\'s BODY (its whole multi-paragraph text). Send "body" next time.',
    );
  console.log(
    reopened
      ? `State: ${task.state} → open — reopened, because its scope changed after it was finished; prior evidence is stale.`
      : `State unchanged: ${task.state}.`,
  );
  return 0;
}

/**
 * USER RULING (msg zt3zxe5iilinn6qrul6l): "if I add context to task, it must go to open."
 *
 * Whatever the task was — done, archived, validating, deferred, held on a question — the user's
 * note puts it back in the pool. In-progress is the one exception: it is already being worked, and
 * `notifyRunningAgent` hands the note to that worker; flipping it would orphan the live run.
 *
 * An unresolved question would hold the task on 'questions' through the `task_questions_state`
 * event, so each is SETTLED, naming the note — never answered: the note is the user's words, but
 * not a reply to that question. Done/validating lose their per-AC checks as `state` reopening does.
 * Returns the state it left, or undefined when nothing moved.
 */
async function reopenForUserContext(
  db: Surreal,
  task: TaskRecord,
  noteHandle: string,
): Promise<TaskState | undefined> {
  const deferred = task.deferred_until !== undefined || task.deferred_on !== undefined;
  if (task.state === 'in_progress' || (task.state === 'open' && !deferred)) return undefined;
  for (const q of (task.questions ?? []).filter(isUnresolved))
    await settleQuestion(
      db,
      task.id,
      q.id,
      'The user added context to the task instead of answering; the task went back to open.',
      `note [${noteHandle}]`,
    );
  await setTaskState(db, task.id, 'open');
  if (task.state === 'done' || task.state === 'validating')
    await updateTaskFields(db, task.id, { ac_checks: undefined });
  return task.state;
}

/**
 * A deferred ancestor prunes its whole subtree from the router (`prunesSubtree`), so the user's
 * note on a task under it would reopen nothing anyone serves. Their note is the reason to retry:
 * every deferred ancestor is woken. Returns the short ids woken.
 */
async function wakeDeferredAncestors(
  db: Surreal,
  task: TaskRecord,
  noteHandle: string,
): Promise<string[]> {
  const woken: string[] = [];
  for (const above of await getAncestors(db, task.id)) {
    if (above.deferred_until === undefined && above.deferred_on === undefined) continue;
    await resumeTask(
      db,
      above.id,
      `the user added context to ${shortId(task.id)} under it, note [${noteHandle}]`,
    );
    woken.push(shortId(above.id));
  }
  return woken;
}

/** `enrich` — append a note to a task's dx_notes (context-only text, no new subtask). */
async function runEnrich(db: Surreal, state: StepState): Promise<number> {
  const { task, error } = await resolveTask(db, state.task);
  if (!task)
    return promptError(
      { page: 'enrich' },
      error ?? 'task not found.',
      'Send: {"page":"enrich","task":"<short-id>","note":"..."}',
      '{"help":"enrich"} = attach note.',
    );
  if (!state.note || state.note.trim() === '') {
    console.log(stepLine({ page: 'enrich', task: shortId(task.id) }));
    console.log('');
    console.log(
      `Step: enrich — append context to ${shortId(task.id)} "${orderText(task)}". Add "note": "..." and re-send.`,
    );
    return 0;
  }
  // The duplicate collapse and the join both live in `appendNote` — see its docblock for the
  // retry that made the collapse necessary. `supersede-note` writes its governing note through
  // the same function, so the two append paths cannot drift.
  const appended = appendNote(task.dx_notes ?? '', state.note);
  if (appended.duplicate) {
    console.log(
      clampVerdict(
        `✓ ${shortId(task.id)} "${orderText(task)}" already carries this note — not appended twice.`,
      ),
    );
    return 0;
  }
  // A re-worded repeat is collapsed too — see `nearIdenticalNote`. The user's own words always
  // land: they typed them, and nothing on the task outranks them.
  const repeat =
    state.fromUser === true || CLI.caller === 'user'
      ? undefined
      : nearIdenticalNote(task.dx_notes, state.note);
  if (repeat) {
    console.log(
      clampVerdict(
        `✓ ${shortId(task.id)} "${orderText(task)}" already says this in note [${repeat.id}] — ` +
          'near-identical note, no new measurement, not appended.',
      ),
    );
    console.log(
      '  Something in it IS new? Add only that, or retire the old note: {"page":"supersede-note"}.',
    );
    return 0;
  }
  // ONE LIVE SUPERVISOR HANDOFF PER TASK. Each handoff is the supervisor's whole current read of
  // the task, carrying forward what still holds, so the one before it is retired into it: on
  // djlehjju7wyvhe0whb3i four handoffs piled up and a worker obeyed a stale, wrong one.
  const notes =
    CLI.caller === 'supervisor'
      ? noteBlocks(appended.notes)
          .map(block => {
            const note = parseNote(block);
            return note.author === 'supervisor' && !note.supersededBy && note.id !== appended.handle
              ? noteBlock({ ...note, supersededBy: appended.handle })
              : block;
          })
          .join('\n')
      : appended.notes;
  // A confirmed premise re-stamps the task: the next start asks again only if a file it is about
  // moves after this check. Files read for the check join the list it watches.
  const files = normalizeFiles(stepProjectRoot(), [...task.files, ...(state.files ?? [])]);
  await updateTaskFields(db, task.id, {
    dx_notes: notes,
    ...(files.length > task.files.length ? { files } : {}),
    ...(state.premise === 'holds' ? { premise_at: Date.now() } : {}),
  });
  const byUser = state.fromUser === true || CLI.caller === 'user';
  const reopenedFrom = byUser ? await reopenForUserContext(db, task, appended.handle) : undefined;
  const wokenAncestors = byUser ? await wakeDeferredAncestors(db, task, appended.handle) : [];
  await notifyRunningAgent(
    db,
    task,
    state,
    state.fromUser === true
      ? `USER added context to this task while you were working it: "${clampNotice(state.note)}" — ` +
          'it is not optional background, act on it before you finish.'
      : CLI.caller === 'supervisor'
        ? `SUPERVISOR added handoff to this task while you were working it: "${clampNotice(state.note)}" — ` +
          "weigh it against code and user's rulings; it is not user speaking."
        : `context was added to this task while you were working it: "${clampNotice(state.note)}"`,
    undefined, // lane: whatever the caller declared; the process-derived caller carries who wrote
    // forceNotify: neither the user nor the supervisor is a lane, so the lane gate would drop this
    // notice on the floor — and their mid-flight context is precisely what must reach the worker.
    state.fromUser === true || CLI.caller === 'supervisor',
  );
  console.log(clampVerdict(`✓ enriched ${shortId(task.id)} "${orderText(task)}".`));
  if (reopenedFrom) console.log(`  reopened: was [${reopenedFrom}], now [open].`);
  if (wokenAncestors.length)
    console.log(`  woke deferred ancestor(s): ${wokenAncestors.join(', ')}.`);
  // The handle, HERE, because not printing it is what forced an extra `show` on the caller who
  // then wanted to retire the note this one replaces (ydck9z4l71x3xmtgdros): `correct-note` and
  // `supersede-note` address notes by handle, and until now the only surface that printed one was
  // `show`. Derived from the text, so it costs nothing but a call to `noteHandle`.
  console.log(
    `  [${appended.handle}] — id {"page":"correct-note"} and {"page":"supersede-note"} take for this note.`,
  );
  // The write half was never checkable from the caller side: this is the read-back that confirms
  // the note landed on the task the caller meant, and shows what it now sits after.
  console.log(`Read note list back: {"page":"show","task":"${shortId(task.id)}"}`);
  // New context can change what the task is ABOUT — so the index is worth re-reading against it.
  // `task` is the row as it was read, whose `dx_notes` predate this append; the ranking only gets
  // sharper once the note is in it, and re-fetching for a pointer line is not worth the read.
  // The note is already written: a pointer read that throws must not exit 1, or the dashboard
  // reads the saved note as refused and puts the typed words back in the box (2zt87kpw4ycj6iocdeyl).
  try {
    for (const line of await topicIndexPromptLines(db, task)) console.log(line);
  } catch (err) {
    console.error(
      `topic index pointer skipped: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return 0;
}

/**
 * The append `enrich` performs, as a pure function, so `supersede-note` can write the governing
 * note without re-implementing handle minting, the `dx_notes` join, or the duplicate collapse —
 * one writer, two callers.
 *
 * A verbatim re-send is a RETRY, not a second fact. The same ~500-word note was appended to
 * 5qfis16aiprz7osfa541 three times on 2026-08-30 because stdout was piped through a filter that
 * hid the success line, so the caller re-sent a write that had already succeeded — and no step
 * page can remove a `dx_notes` entry, so every duplicate is permanent. Collapse to a no-op
 * (matched on whole newline-delimited blocks, the shape appends actually produce) rather than
 * refusing: the caller wanted the note ON the task, and it is. Contrast `appendWorkLog`, whose
 * plain append is deliberate — two identical progress entries are two real events.
 */
function appendNote(
  existing: string,
  text: string,
): { notes: string; handle: string; duplicate: boolean } {
  // Matched on the note's TEXT: the stamp differs on every retry, the words do not. A retired
  // note with the same words is not a match — writing it again is a new, live note.
  const duplicate = taskNotes(existing).some(n => !n.supersededBy && n.text === text);
  // One block however many lines the text has — `noteBlock` keeps its line breaks inside it.
  const stamped = noteBlock({ text, ...noteSigner(CLI.caller) });
  return {
    notes: duplicate ? existing : existing !== '' ? `${existing}\n${stamped}` : stamped,
    handle: noteHandle(text),
    duplicate,
  };
}

/**
 * Notes as EVERY surface prints them: numbered, each carrying the handle a caller quotes back,
 * and a retired one marked so plainly it cannot be read as a live instruction.
 */
function noteLines(
  notes: string | undefined,
  { retired = false, newestFirst = false } = {},
): string[] {
  const shown = taskNotes(notes).filter(note => retired || !note.supersededBy);
  if (newestFirst) shown.reverse();
  return shown.map((note, i) => {
    // The author says whose word it is; USER in capitals because it is the one that outranks.
    const by = note.author ? `${note.author === 'user' ? 'USER' : note.author} ${note.at}: ` : '';
    // A multi-line note's later lines are indented under it, so they read as the same note.
    const text = note.text.replaceAll('\n', '\n     ');
    if (note.supersededBy)
      return `  ${i + 1}. [${note.id}] RETIRED — superseded by ${note.supersededBy}, do not act on it: ${by}${text}`;
    // A note that states a measurement and no way to re-take it is marked where it is READ, not
    // where it was written: the mark is derived from the text, so it lands on the whole existing
    // corpus too. See `noteMeasuredThen` for why this is not an as-of stamp.
    const mark = note.measuredThen ? 'MEASURED-THEN ' : '';
    return `  ${i + 1}. [${note.id}] ${by}${mark}${text}`;
  });
}

/**
 * Live notes as the BRIEF pages (`start`, `work`) print them: NEWEST FIRST, bounded the way
 * `workLogLines` bounds the log, and printed where a worker reads before it acts.
 *
 * Measured on `task:ix7bruuphc52lsdbp2gb`: eight long notes, the current one — "the work is done,
 * just close it" — the 8th of 8, below ~4000 words of superseded ones, and the `work` page printed
 * no notes at all. Four worker runs obeyed the read-the-page hint above them and never reached it.
 *
 * So the newest note always prints whole, older ones follow while they fit the budget, and the
 * rest are WITHHELD with a count and the one call that prints them all. Nothing is clamped: a
 * half-printed ruling reads as a whole one.
 */
const BRIEF_NOTE_WINDOW = 3;
const BRIEF_NOTE_BUDGET = 2_000;

function briefNoteLines(notes: string | undefined, sid: string): string[] {
  const live = noteLines(notes, { newestFirst: true });
  if (live.length === 0) return [];
  const shown: string[] = [];
  let budget = BRIEF_NOTE_BUDGET;
  for (const line of live.slice(0, BRIEF_NOTE_WINDOW)) {
    if (shown.length > 0 && line.length > budget) break;
    budget -= line.length;
    shown.push(line);
  }
  const withheld = live.length - shown.length;
  return [
    `Notes (${live.length} live) — NEWEST FIRST, first = current` +
      (withheld === 0
        ? ':'
        : ` — showing ${shown.length}. Other ${withheld} older ` +
          `${withheld === 1 ? 'is' : 'are'} NOT on this page: read them all with ` +
          `{"page":"show","task":"${sid}"} (it prints and changes nothing):`),
    ...shown,
  ];
}

/**
 * The line ABOVE a note list that says which note governs — printed once, and only when there are
 * two live notes to disagree. USER RULING, 2026-09-28: a newer note outranks an older one, a
 * contradiction is settled without the user where it can be, and an agent that disagrees with the
 * user says so once, with every reason, then does what the user answers. USER RULING, 2026-10-07: a
 * USER note the agent agrees with is acted on, not parked, even when it contradicts current code.
 */
function notePrecedenceLines(notes: string | undefined): string[] {
  if (taskNotes(notes).filter(n => !n.supersededBy).length < 2) return [];
  return [
    '  Precedence: newer outranks older, and USER note outranks agent and supervisor notes. ' +
      'Two notes conflict? Retire loser with {"page":"supersede-note"}. USER note proposes ' +
      'change you agree with, even against code or calling itself architectural? Do it, log ' +
      '[decision]. Ask user (ONE question, every reason at once) only when USER note conflicts ' +
      'with another USER note or ruling, or you disagree with it — and then do what they answer.',
  ];
}

/**
 * The line that stands in for the retired notes a list left out. Retired notes stay in the log for
 * history; a reader acting on the task needs only the note that governs, so they cost it nothing
 * unless one is really needed.
 */
function retiredNotesLine(notes: string | undefined, sid: string): string[] {
  const n = taskNotes(notes).filter(note => note.supersededBy).length;
  if (n === 0) return [];
  return [
    `  ${n} retired note${n === 1 ? '' : 's'} hidden — each overruled by later note. Read them ` +
      `({"page":"show","task":"${sid}","retiredNotes":true}) ONLY if live note cites handle ` +
      'you cannot act on without it.',
  ];
}

/**
 * The advisory that follows a printed note list when anything in it is MEASURED-THEN — one line,
 * once, rather than a sentence of prose per note.
 *
 * It names the retire call-shape INLINE with a real handle already filled in. Handles have
 * printed beside every note since ifcktt4ahbesca2lodz8, and `supersede-note` shipped with them,
 * so reaching the page was never the cost: NOTICING there was something to retire was. Three of
 * the five recorded instances were briefs that quoted a stale note and a live one at equal
 * weight, which is exactly what a reader cannot see.
 */
function noteRemeasureLines(notes: string | undefined, sid: string): string[] {
  const all = taskNotes(notes);
  const marked = all.filter(n => !n.supersededBy && n.measuredThen);
  const first = marked[0];
  if (!first) return [];
  return [
    `  ${marked.length} of ${all.length} above marked MEASURED-THEN: each states a ` +
      'measurement and names no way to re-take it. It was true WHEN WRITTEN and nothing here ' +
      'claims it still is — re-measure before acting on one, then retire it: ' +
      `{"page":"supersede-note","task":"${sid}","note":"${first.id}","to":"<dx…… id of note that governs>"}` +
      ' — "to" takes either [dx……] id of note that already exists or TEXT of the ' +
      're-measured note, which that one call writes and retires into.',
  ];
}

/** The note a handle names, with the index of its block, or `undefined`. */
function findNoteByHandle(
  blocks: string[],
  ref: string,
): undefined | { index: number; note: ParsedNote } {
  const wanted = ref.trim();
  const index = blocks.findIndex(b => parseNote(b).id === wanted);
  if (index < 0) return undefined;
  const block = blocks[index];
  if (block === undefined) return undefined;
  return { index, note: parseNote(block) };
}

/** Shared refusal for a handle that names no note: say which ids DO exist, so the caller
 * retargets in one hop instead of guessing (and catch the id/text mix-up these pages invite).
 *
 * `field` is the KEY that carried the bad handle, because the mix-up is not symmetric. On `"note"`
 * it can only be a wrong id — the note being retired or corrected has to already exist, so enrich
 * cannot help. On `supersede-note`'s `"to"` the pasted thing was usually the text of a note the
 * caller had not written yet (three recorded times, ydck9z4l71x3xmtgdros); that case no longer
 * REACHES this refusal, because text in `"to"` is now written and retired into in one call. What
 * still reaches it is a `"to"` shaped like a handle that names nothing — a typo, or an id from
 * another task — so the refusal says why the shape decided it, and names both ways out.
 *
 * The paste is quoted TRUNCATED with its real length. A 1.5kB paragraph read back whole is the
 * other half of why this refusal was unreadable; the STEP echo above it is still verbatim, since
 * that line is the canonical replay of what was received. */
function unknownNoteRefusal(
  page: string,
  sid: string,
  ref: string,
  blocks: string[],
  field: 'note' | 'to' = 'note',
): number {
  const ids = blocks.map(b => parseNote(b).id);
  const quoted = ref.length > 120 ? `${ref.slice(0, 120)}… (${ref.length} chars)` : ref;
  const mixedUp =
    field === 'to'
      ? 'This is SHAPED like note id (dx + 6 hex) but names no note here, so it was read as an ' +
        'ID CLAIM and refused rather than written as new note — mistyped handle must never ' +
        'silently become note nobody meant to write. Send id from list below, or send ' +
        "governing note's TEXT instead and this page writes it and retires into it in the " +
        'same call. '
      : '"note" takes note\'s ID, not its text. ';
  return promptError(
    { page, task: sid, [field]: ref },
    `no note "${quoted}" on ${sid}.`,
    (field === 'to' || /\s/.test(ref) ? mixedUp : '') +
      (ids.length > 0
        ? `Ids on this task: ${ids.join(', ')} — {"page":"show","task":"${sid}"} prints each ` +
          'one beside its note.'
        : `${sid} carries no notes — {"page":"enrich"} writes first one.`),
    `{"help":"${page}"} = ${
      page === 'correct-note'
        ? "replace one note's text"
        : page === 'delete-note'
          ? 'remove one note'
          : 'retire one note into later one'
    }.`,
  );
}

/**
 * Blanks every quoted span — backtick, double-quote, and single-quote where the delimiter is a
 * quote rather than an apostrophe — preserving length so an offset still means what it meant.
 * The apostrophe rule is the usual one: an opener follows whitespace or an opening bracket, a
 * closer precedes whitespace or closing punctuation, so `Library's` is neither.
 */
function blankQuotedSpans(text: string): string {
  const out = text.split('');
  const opensQuote = (c: string | undefined) => c === undefined || /[\s=([{,:>]/.test(c);
  const closesQuote = (c: string | undefined) =>
    c === undefined || /\s/.test(c) || /[.,;:)\]}!?]/.test(c);
  let i = 0;
  while (i < out.length) {
    const delim = text[i];
    if (delim === '`' || delim === '"' || (delim === "'" && opensQuote(text[i - 1]))) {
      let j = i + 1;
      while (j < out.length) {
        if (text[j] === '\\') {
          j += 2;
          continue;
        }
        if (text[j] === delim && (delim !== "'" || closesQuote(text[j + 1]))) break;
        j += 1;
      }
      if (j < out.length) {
        for (let k = i; k <= j; k += 1) out[k] = ' ';
        i = j + 1;
        continue;
      }
    }
    i += 1;
  }
  return out.join('');
}

/**
 * The two-character sequence backslash-n, twice in a row, OUTSIDE every quoted span — a paragraph
 * break that did not survive JSON escaping, with no chance of being a quotation.
 *
 * Why `complete` needs the narrower test that `enrich` does not. Measured over the live tracker
 * on 2026-09-05: of the 15 `dx_notes` blocks carrying the doubled sequence, NINE hold it inside a
 * quoted span and are correct exactly as stored — a `check` that runs
 * printf "bun test v1.3.2\n\nsrc/x.test.ts:\n" (ivrrj8d35ipoe0mtsya1), captured child stdout
 * (tuldy6u6zp9ekn2kgwwx), a JSON dump of measured DOM text (0oxwbocmu2ae8z58942m,
 * t6jjs4b3xoh58swbcy9t), quoted faketest received-values (789xpx3p31oaqslcy5z8,
 * g3tlktnwm1gs0lvtdqsj, rcb41joefdhvvyaxok8i) and a template literal quoted out of the harness
 * source (l7ue89wkovxteuhw7b32, two blocks). A completion payload has to quote those VERBATIM —
 * rephrasing a command or a captured stdout DESTROYS the evidence, which is the one thing the
 * caller cannot be asked to do — so the blanket test would refuse 9 of 15 real payloads. On
 * `enrich`/`correct-note` the blanket test stays: a note's author is describing, not quoting a
 * measurement, and rephrasing costs one line.
 */
function hasEscapedProseBreak(text: string): boolean {
  return text.includes('\\n\\n') && blankQuotedSpans(text).includes('\\n\\n');
}

/**
 * Every leaf field of a step request whose text is STORED and later read back as PROSE — the ask
 * a reader is briefed from, an AC, a note, a settlement, a `checked`/`result` line. Each one is
 * guarded against the escaped paragraph break below; the ones that are NOT prose are listed
 * beside them in `NON_PROSE_FIELDS`, and `stringFieldNames()` pairs the two lists against the
 * schema so a NEW string field cannot be added unclassified (and therefore unguarded) — the same
 * shape as `pageFieldNames()`/`schemaFieldNames()`. Nested draft fields are keyed by their LEAF
 * name, so `parts[0].verify` is the same `verify` as the top-level one.
 *
 * Measured over the live tracker 2026-09-06, which is what decided narrow-vs-blanket per field
 * (see `hasEscapedProseBreak`): across 3303 tasks, `ask`/`verify`/`summary` carry the doubled
 * sequence twice and BOTH are damage (37b93oay6cqlupx2cgiz, 82ac5nnvbctbd7v0ko2p), while FOUR
 * asks hold a single `\n` legitimately inside a quoted span — a `printf '%s\n'`, a curl
 * `-w "...\n"`, a quoted `\nSTEP ` split, a leading-ampersand type quoted out of the source —
 * and one of those four (caxdgd58k8l4couv3ycc) is the ask that COMMISSIONED this guard. Of the
 * 980 stored `checked`/`result` lines, five carry the sequence and all five are inside a quoted
 * span, quoting a measurement verbatim (a pasted `'Produce:\napples'`, a faketest received value,
 * a harness string). So an ask and a per-AC check both quote like `evidence`, not like a note:
 * they take the NARROW test. The blanket test stays exactly where its docblock put it —
 * `enrich`'s note and `correct-note`'s text, whose author is describing, not quoting.
 */
const PROSE_FIELDS = new Set([
  'acs',
  'answer',
  'ask',
  'body',
  'checked',
  'constraints',
  'evidence',
  'gap',
  'note',
  'reason',
  'result',
  'settled',
  'summary',
  'text',
  'title',
  'verify',
  'why',
]);

/**
 * The string fields that are NOT prose, and so carry no paragraph-break guard: short ids, handles
 * and selectors (nothing a reader reads as text), plus two deliberate exemptions —
 * `check` is a shell command guide-cli RUNS, where `printf 'a\n\nb'` is the payload and not
 * damage, and `query` is a read-only search term stored nowhere.
 */
const NON_PROSE_FIELDS = new Set([
  'actor',
  'after',
  'before',
  'check',
  'children',
  'context',
  'duplicateTarget',
  'folder',
  'help',
  'message',
  'messages',
  'move_to',
  'noteId',
  // `parts[].notes` carries `dx......` HANDLES of the parent's notes, not note text — the note
  // bodies themselves were written (and prose-guarded) by `enrich` on the task being split.
  'notes',
  'on',
  'page',
  'parent',
  'query',
  'question',
  'subtask',
  'tag',
  'tags',
  'targets',
  'task',
  'tasks',
  'to',
]);

/**
 * Which test guards this field on this page. Blanket only where its own docblock earned it —
 * `enrich`'s note and `correct-note`'s replacement text; every other prose field may be quoting a
 * measurement verbatim and takes the narrow one.
 */
function hasEscapedProseBreakOn(page: string | undefined, field: string, text: string): boolean {
  const blanket =
    (page === 'enrich' && field === 'note') || (page === 'correct-note' && field === 'text');
  return blanket ? text.includes('\\n\\n') : hasEscapedProseBreak(text);
}

/** Every prose value a request actually carries, with the path a caller can type — top-level
 *  fields, string arrays (`acs[1]`) and the nested drafts (`acChecks[0].result`). */
function proseValues(state: StepState): { field: string; label: string; text: string }[] {
  const found: { field: string; label: string; text: string }[] = [];
  const take = (field: string, label: string, value: unknown) => {
    if (typeof value === 'string' && PROSE_FIELDS.has(field))
      found.push({ field, label, text: value });
  };
  for (const [key, value] of Object.entries(state as Record<string, unknown>)) {
    if (typeof value === 'string') take(key, key, value);
    else if (Array.isArray(value))
      value.forEach((element: unknown, i) => {
        if (typeof element === 'string') take(key, `${key}[${i}]`, element);
        else if (element !== null && typeof element === 'object')
          for (const [leaf, nested] of Object.entries(element as Record<string, unknown>))
            take(leaf, `${key}[${i}].${leaf}`, nested);
      });
  }
  return found;
}

/**
 * The two-character sequence backslash-n, twice, is a paragraph break that did not survive JSON
 * escaping — the call-site bug that put mangled notes in the tracker with no way to fix them
 * (ifcktt4ahbesca2lodz8). REFUSED rather than normalised: prose that legitimately writes ABOUT
 * the escape sequence exists in this very tracker, and this page cannot tell it from damage —
 * the caller can, and rephrasing costs one line where a silently rewritten note is undetectable.
 *
 * Shared by two DIFFERENT tests: the blanket `includes` on `enrich`/`correct-note`, and
 * `hasEscapedProseBreak` everywhere else — an ask, an AC, a settlement and a per-AC `checked`
 * line may all quote a measurement verbatim, where rephrasing destroys the thing quoted. Same
 * refusal text either way — the fix it teaches is the same fix. Applied for EVERY page at the one
 * seam every request passes through (`runStep`), over `proseValues`, so the guard cannot be
 * missed by a page added later; `field` is the typeable path, e.g. `acChecks[0].result`.
 */
function escapedBreakRefusal(page: string, sid: string | undefined, field: string): number {
  return promptError(
    { page, ...(sid ? { task: sid } : {}) },
    `"${field}" contains two-character sequence backslash-n twice in row.`,
    'That is almost always paragraph break that did not survive JSON escaping, and it is what ' +
      'stored mangled notes this page exists to repair. Send REAL newlines, and do it with ' +
      'NOTHING long as shell token: (1) write each long field to its own file with QUOTED ' +
      "heredoc (<<'EOF'); (2) write composer to .js FILE, not to `node -e`; (3) run " +
      '`node compose.js <dir>`, letting composer read those files, JSON.stringify them and ' +
      'spawn this CLI with argv ARRAY. Inlined `node -e` script is only half-fix: one ' +
      'apostrophe in prose ("start\'s") closes shell quote and shell blames paren on an ' +
      'innocent line. Writing ABOUT escape sequence instead? Spell it out in words.',
    `{"help":"${page}"} = how this page takes prose.`,
  );
}

/**
 * `correct-note` — REPLACE the text of ONE note, addressed by the handle `show` prints.
 *
 * `dx_notes` was append-only with no update and no delete, so a note written wrong could never be
 * fixed: the only recovery was a SECOND note saying the first was wrong, which leaves both
 * readable and equally weighted. Measured cost, twice. Two notes were stored with literal
 * backslash-n runs where paragraph breaks belonged and stayed mangled. And a brief generated from
 * a task quoted six notes at equal weight, three of which HEAD had already invalidated, and the
 * worker acting on them lost a whole cycle (3gm3s1vrdo4jwk0e6cv2).
 *
 * REPLACES rather than annotating, unlike `correct-context`: the case this page is for is a note
 * whose stored bytes are not what its author wrote, where the old text has no evidential value
 * and keeping it just re-creates the two-readings problem. When BOTH readings are real — two
 * honest rulings and the later one governs — that is `supersede-note`, which keeps them both.
 * The replaced text is printed in the receipt, so the transcript still holds what was there.
 */
async function runCorrectNote(db: Surreal, state: StepState): Promise<number> {
  const { task, error } = await resolveTask(db, state.task);
  if (!task)
    return promptError(
      { page: 'correct-note' },
      error ?? 'task not found.',
      'Send: {"page":"correct-note","task":"<short-id>","note":"<note id>","text":"<the corrected text>"}',
      '{"help":"correct-note"} = replace one note\'s text.',
    );
  const sid = shortId(task.id);
  const blocks = noteBlocks(task.dx_notes);
  if (!state.note) return unknownNoteRefusal('correct-note', sid, state.note ?? '', blocks);
  const found = findNoteByHandle(blocks, state.note);
  if (!found) return unknownNoteRefusal('correct-note', sid, state.note, blocks);
  if (!state.text || state.text.trim() === '') {
    console.log(stepLine({ page: 'correct-note', task: sid, note: state.note }));
    console.log('');
    console.log(`Step: correct-note — ${state.note} on ${sid} currently reads:`);
    console.log(`  ${found.note.text}`);
    console.log('Add "text": "<the corrected text>" and re-send. It REPLACES text above.');
    return 0;
  }
  if (RETIRED_MARK.test(state.text))
    return promptError(
      { page: 'correct-note', task: sid, note: state.note },
      "note's text may not begin with RETIRED marker.",
      'That marker is written only by {"page":"supersede-note"}, so that reader can trust it. ' +
        'Retire this note into later one with {"page":"supersede-note","task":"' +
        `${sid}","note":"${state.note}","to":"<the note that governs>"}.`,
      '{"help":"correct-note"} = replace one note\'s text.',
    );
  // The retirement marker survives a correction: correcting the WORDING of a note that a later
  // one already overruled must not quietly promote it back to a live instruction.
  // The corrector signs the new wording: the stamp says who wrote the text a reader sees.
  const next = [...blocks];
  next[found.index] = noteBlock({
    ...found.note,
    text: state.text,
    ...noteSigner(CLI.caller),
  });
  await updateTaskFields(db, task.id, { dx_notes: next.join('\n') });
  const naming = `it now reads as ${noteHandle(state.text)}`;
  console.log(`✓ note ${state.note} on ${sid} corrected — ${naming}.`);
  console.log(`  was: ${found.note.text}`);
  console.log(`  now: ${state.text}`);
  console.log(
    '  Handle is derived from note text, so it changed with text. Quote it from ' +
      `{"page":"show","task":"${sid}"}.`,
  );
  // Verdict repeated last: a receipt buried above a long dump is how three duplicate notes got
  // written to one task in the first place (wmt01xoz5l90edy8sip1).
  console.log(`✓ corrected ${state.note} on ${sid} — ${naming}.`);
  return 0;
}

/**
 * `supersede-note` — retire ONE note by naming the LATER note that governs instead. Both stay
 * readable; the retired one stops reading as an order.
 *
 * The measured failure (ymfjmfk6nwmx6961tflm): one task accumulated two same-day notes ruling
 * OPPOSITE things, with nothing marking which governed, and a worker reading top-down could have
 * implemented either. The append-only recovery — a THIRD note declaring the second operative —
 * left all three at equal weight, and a generated brief quotes them all.
 *
 * `"to"` takes an existing `[dx……]` handle OR the TEXT of the governing note, which this page
 * then writes and retires into in ONE call — the handle-shaped/prose split is decided by
 * `NOTE_HANDLE_SHAPE`, so a mistyped id is still refused instead of becoming a note. `"note"`
 * takes only an id, because a note that was never written cannot be retired.
 *
 * Same shape as `supersede-context`: the target is the note being RETIRED, because the reader who
 * wants to retire something is holding the id of the note they distrust, and `"to"` names what to
 * read instead — nothing is retired into thin air. `"clear": true` undoes it in one call, since a
 * mis-aimed retirement is the same class of unfixable write this page exists to end.
 */
async function runSupersedeNote(db: Surreal, state: StepState): Promise<number> {
  const { task, error } = await resolveTask(db, state.task);
  if (!task)
    return promptError(
      { page: 'supersede-note' },
      error ?? 'task not found.',
      'Send: {"page":"supersede-note","task":"<short-id>","note":"<retired note id>","to":"<id or TEXT of the note that governs>"}',
      '{"help":"supersede-note"} = retire one note into later one.',
    );
  const sid = shortId(task.id);
  const blocks = noteBlocks(task.dx_notes);
  if (!state.note) return unknownNoteRefusal('supersede-note', sid, state.note ?? '', blocks);
  const found = findNoteByHandle(blocks, state.note);
  if (!found) return unknownNoteRefusal('supersede-note', sid, state.note, blocks);

  if (state.clear === true) {
    const next = [...blocks];
    next[found.index] = noteBlock({ ...found.note, supersededBy: undefined });
    await updateTaskFields(db, task.id, { dx_notes: next.join('\n') });
    console.log(stepLine({ page: 'supersede-note', task: sid, note: state.note, clear: true }));
    console.log(`✓ note ${state.note} on ${sid} is live again — nothing supersedes it.`);
    console.log(`  ${found.note.text}`);
    return 0;
  }

  if (!state.to)
    return promptError(
      { page: 'supersede-note', task: sid, note: state.note },
      'no governing note named.',
      'Add "to": "<dx…… id of LATER note that governs, or its TEXT>" — note is never ' +
        'retired into thin air, since whole point of marker is to name what to read ' +
        'instead. Text is written as new note and retired into in same call. To undo an ' +
        'earlier retirement send "clear": true.',
      '{"help":"supersede-note"} = retire one note into later one.',
    );
  // `to` is EITHER an existing handle or the TEXT of the note that governs from here on, and the
  // discrimination is the whole risk of accepting both. `NOTE_HANDLE_SHAPE` is derived from
  // `noteHandle`, the minter: anything shaped like a handle is an ID CLAIM, so a mistyped one is
  // refused exactly as before — turning it into a note would write a note nobody meant to write
  // and retire a good one into it. Everything else is text, and the two-call dance it used to
  // force (enrich, read the handle off the receipt, send it back) is what this collapses: the
  // recorded failure is an enrich that lands followed by a handle that is never sent, leaving the
  // task carrying the fresh note and the stale one at equal weight (ydck9z4l71x3xmtgdros, three
  // times). The two-call form still works — an existing handle behaves exactly as it always did.
  const wanted = state.to.trim();
  const existing = findNoteByHandle(blocks, wanted);
  if (!existing && NOTE_HANDLE_SHAPE.test(wanted))
    return unknownNoteRefusal('supersede-note', sid, state.to, blocks, 'to');
  // Written text passes the same paragraph-break guard `enrich`'s note does — this is a note
  // write path, and the router's guard does not cover it because `to` is classified as an id
  // field on four other pages (see NON_PROSE_FIELDS).
  if (!existing && hasEscapedProseBreakOn('enrich', 'note', wanted))
    return escapedBreakRefusal('supersede-note', sid, 'to');
  const created = existing ? undefined : appendNote(task.dx_notes ?? '', wanted);
  const governs = existing
    ? { id: existing.note.id, text: existing.note.text }
    : { id: created?.handle ?? '', text: wanted };
  if (governs.id === found.note.id)
    return promptError(
      { page: 'supersede-note', task: sid, note: state.note },
      'note cannot supersede itself.',
      '"to" must name DIFFERENT note — one reader should act on instead. Wrong WORDING ' +
        'rather than wrong ruling? That is {"page":"correct-note"}.',
      '{"help":"supersede-note"} = retire one note into later one.',
    );
  // ONE write for both acts. The governing note is appended at the END, so `found.index` still
  // addresses the same block, and a caller never sees a task carrying a new note and no
  // retirement (or the reverse) because a second call was lost.
  const next = noteBlocks(created ? created.notes : (task.dx_notes ?? ''));
  next[found.index] = noteBlock({ ...found.note, supersededBy: governs.id });
  await updateTaskFields(db, task.id, { dx_notes: next.join('\n') });
  console.log(stepLine({ page: 'supersede-note', task: sid, note: found.note.id, to: governs.id }));
  console.log(
    `✓ note ${found.note.id} on ${sid} is RETIRED — superseded by ${governs.id}. Both stay ` +
      'readable; every surface that prints notes now marks retired one.',
  );
  // BOTH acts on the receipt when this call wrote the governing note: the handle it minted is the
  // id every other note page takes, and not printing it is what forced the extra round trip.
  if (created && !created.duplicate)
    console.log(
      `  created: [${created.handle}] — written by this call as new note, and id ` +
        '{"page":"correct-note"} and {"page":"supersede-note"} take for it.',
    );
  console.log(`  retired: ${found.note.text}`);
  console.log(`  governs: ${governs.text}`);
  console.log(
    `  Undo: {"page":"supersede-note","task":"${sid}","note":"${found.note.id}","clear":true}.` +
      (created && !created.duplicate ? ' Note this call wrote STAYS — no page removes note.' : ''),
  );
  return 0;
}

/**
 * `delete-note` — REMOVE one note from a task, addressed by its handle.
 *
 * The user's remove control on a board context entry: a note added by mistake has no evidential
 * value, and retiring it would force a governing note that does not exist. Asked first like
 * `delete-context` — without `"confirm": true` nothing is removed. A note that another note is
 * retired INTO is refused, since that marker would then name a handle no block has.
 */
async function runDeleteNote(db: Surreal, state: StepState): Promise<number> {
  const { task, error } = await resolveTask(db, state.task);
  if (!task)
    return promptError(
      { page: 'delete-note' },
      error ?? 'task not found.',
      'Send: {"page":"delete-note","task":"<short-id>","note":"<note id>","confirm":true}',
      '{"help":"delete-note"} = remove one note.',
    );
  const sid = shortId(task.id);
  const blocks = noteBlocks(task.dx_notes);
  if (!state.note) return unknownNoteRefusal('delete-note', sid, state.note ?? '', blocks);
  const found = findNoteByHandle(blocks, state.note);
  if (!found) return unknownNoteRefusal('delete-note', sid, state.note, blocks);
  const retiredInto = blocks.map(parseNote).filter(n => n.supersededBy === found.note.id);
  if (retiredInto.length > 0)
    return promptError(
      { page: 'delete-note', task: sid, note: state.note },
      `note ${state.note} governs ${retiredInto.map(n => n.id).join(', ')}, which is retired into it.`,
      'Deleting it would leave that marker naming nothing. Clear retirement first: ' +
        retiredInto
          .map(n => `{"page":"supersede-note","task":"${sid}","note":"${n.id}","clear":true}`)
          .join(' '),
      '{"help":"delete-note"} = remove one note.',
    );
  if (state.confirm !== true) {
    console.log(stepLine({ page: 'delete-note', task: sid, note: state.note }));
    console.log('');
    console.log(`Step: delete-note — ${state.note} will be removed from ${sid}:`);
    console.log(`  ${found.note.text}`);
    console.log('Add "confirm":true and re-send to delete. Nothing is removed yet.');
    console.log(resendLine({ page: 'delete-note', task: sid, note: state.note, confirm: true }));
    return 0;
  }
  await updateTaskFields(db, task.id, {
    dx_notes: blocks.filter((_, i) => i !== found.index).join('\n'),
  });
  console.log(`✓ deleted note ${state.note} from ${sid}: ${found.note.text}`);
  return 0;
}

/**
 * `show` — READ one task by id: its body, its acceptance criteria, and every `dx_notes` note in
 * append order. Read-only: no state change, no `dx_notes` append, no `change_notice` flush, safe
 * on a done or archived task.
 *
 * The gap it closes: `enrich` wrote to `dx_notes` and NO page read those notes back, so an
 * enrichment was write-only from the caller side and a mis-targeted one was undetectable. The
 * measured cost was not convenience. Two triage runs appended CONTRADICTORY rulings to one task
 * (g3tlktnwm1gs0lvtdqsj, 8shy0jyh21676e75iulq) because neither could see the other's note, and it
 * was settleable only because the answer happened to also exist in committed code. And the only
 * way to see a task at all was to WRITE to it — `enrich` echoes the title back, `prioritize`
 * echoes the moved task's body — so every read cost an append (one ranking was made blind and
 * corrected by accident) and a done task could be silently mutated by an agent that only wanted
 * to look.
 *
 * Notes print NEWEST FIRST (the current ruling leads instead of sitting under every superseded
 * one) and the ordering is STATED, not implied: `dx_notes` carries no
 * timestamps, so append order is the only IMPLICIT supersession signal there is — and reading two
 * stacked rulings in the wrong order is exactly how the recorded contradiction would have been
 * resolved backwards. Each note also prints the `[dx……]` handle that `correct-note` and
 * `supersede-note` take, so a wrong one can be said to be wrong ON THE RECORD rather than only
 * by being further down the list.
 *
 * Not `{"page":"context","task":X}`, which does resolve an arbitrary id and prints the body: it
 * prints only the shared-context ROWS behind that body and never `dx_notes`, and its name says
 * shared context. This page names what a reader is actually asking for.
 */
async function runShow(db: Surreal, state: StepState): Promise<number> {
  if (state.task !== undefined) {
    const ref = state.task.replace(/^task:/, '');
    const task = await findTaskByShortId(db, ref);
    if (!task) {
      // Ids are opaque across tables, and `enrich`'s "task not found" on a LIVE shared-context row
      // once cost a whole triage run briefed to investigate a fabricated id (nothing had been
      // fabricated). Look in the other table before answering.
      const ctx = await findContextByShortId(db, ref);
      if (ctx)
        return promptError(
          { page: 'context', task: state.task },
          `"${ref}" is shared-context row, not task.`,
          'Read it with {"page":"context","query":"<a word of its text>"} — or see it in full via task that cites it. To change it: {"page":"discovery"} / {"page":"supersede-context"}.',
          '{"help":"context"} = shared context table.',
        );
      return promptError(
        { page: 'show', task: state.task },
        taskNotFound(ref),
        `Check short id. Ids are exact keys — {"page":"search"} ranks by MEANING and cannot find one. ${OTHER_FOLDER_HINT}`,
        '{"help":"show"} = read one task by id.',
      );
    }
    return showTask(db, task, state.retiredNotes === true);
  }
  const { task, error } = await resolveTask(db, undefined);
  if (!task)
    return promptError(
      { page: 'show' },
      error ?? 'no task given.',
      'Send: {"page":"show","task":"<short-id>"}',
      '{"help":"show"} = read one task by id.',
    );
  return showTask(db, task, state.retiredNotes === true);
}

/** Render one task, read-only. Split out so both `show` branches print the identical block. */
async function showTask(db: Surreal, task: TaskRecord, retiredNotes = false): Promise<number> {
  const sid = shortId(task.id);
  const children = await getChildren(db, task.id);
  const states = await effectiveStatesFor(db, [task, ...children]);
  // Completion keeps an edge onto finished work; it is shown apart, since it waits on nothing
  // until that blocker is reopened.
  const blockers = await getTasksByIds(db, (task.blocked_by ?? []).map(String));
  const waiting = blockers.filter(b => !blockerFinished(b));
  const finished = blockers.filter(blockerFinished);
  for (const line of justCloseLines(task.dx_notes)) console.log(line);
  console.log(stepLine({ page: 'show', task: sid }));
  console.log('');
  const meta = [
    `[${shownState(task, states)}]`,
    ...(task.priority !== undefined ? [`rank ${task.priority}`] : ['unranked']),
    ...(task.tags.length > 0 ? [`tags: ${task.tags.join(', ')}`] : []),
    ...(waiting.length > 0 ? [`blocked by ${waiting.map(b => shortId(b.id)).join(', ')}`] : []),
    ...(finished.length > 0
      ? [
          `blocks again if reopened: ${finished.map(b => `${shortId(b.id)} [${b.state}]`).join(', ')}`,
        ]
      : []),
    ...(task.parent ? [`parent ${shortId(task.parent)}`] : []),
  ];
  console.log(`${sid}  ${meta.join('  ·  ')}`);
  // A deferral holds the task (and reads as "blocked" on its parent); say so here, not only in the log.
  if (isDeferred(task)) console.log(`Deferred: ${deferralText(task).replace(/^deferred /, '')}`);
  for (const c of children) {
    if (c.state === 'open' && isDeferred(c)) {
      console.log(
        `Held by subtask ${shortId(c.id)} "${c.summary || c.title}" — ${deferralText(c)}`,
      );
    }
  }
  console.log('Body:');
  for (const line of task.title.split('\n')) console.log(`  ${line}`);
  if (task.summary && task.summary !== task.title) console.log(`Summary: ${task.summary}`);
  if (task.verify) console.log(`Done-when: ${task.verify}`);
  // The criterion COUNT, always — the one number a worker needs BEFORE composing `acChecks`, and
  // read off the very list the gate indexes so the board and the gate cannot drift.
  const criteria = taskCriteria(task);
  console.log(
    `Criteria (${criteria.length}) — {"page":"complete"} takes one acChecks entry per criterion, "ac": 1..${criteria.length}:`,
  );
  for (const [i, c] of criteria.entries()) console.log(`  ${i + 1}. ${c}`);
  const notes = noteLines(task.dx_notes, { retired: retiredNotes, newestFirst: true });
  const hidden = retiredNotes ? [] : retiredNotesLine(task.dx_notes, sid);
  if (notes.length === 0 && hidden.length === 0) {
    console.log('Notes: none yet — {"page":"enrich"} appends one.');
  } else {
    // Numbered by newline-delimited BLOCK — the unit `enrich` appends and dedupes on — so a
    // multi-paragraph note shows as several. Said out loud rather than guessed at: there is no
    // stored note boundary to recover, and a count presented as "notes" would be wrong. The
    // `[dx……]` handle beside each one is what {"page":"correct-note"}/{"page":"supersede-note"}
    // take: positions drift, handles do not.
    console.log(
      `Notes — ${notes.length} newline-delimited block(s) (multi-paragraph note shows as ` +
        "several), NEWEST FIRST, first = current. Quote note's [id] to correct or retire it:",
    );
    for (const line of notePrecedenceLines(task.dx_notes)) console.log(line);
    for (const line of notes) console.log(line);
    for (const line of hidden) console.log(line);
    for (const line of noteRemeasureLines(task.dx_notes, sid)) console.log(line);
  }
  for (const line of await completionReceiptLines(db, task)) console.log(line);
  for (const line of workLogLines(task, sid)) console.log(line);
  const questionLines = questionsBlock(task);
  if (questionLines) console.log(questionLines);
  if (children.length > 0) {
    console.log(`Subtasks: ${children.length}`);
    for (const c of children) console.log(taskRowFrom(c, states));
  }
  const refs = task.context_refs ?? [];
  if (refs.length > 0)
    console.log(
      `Shared context: ${refs.length} row(s) — read them with {"page":"context","task":"${sid}"}`,
    );
  // Files that arrived WITH the ask. LISTED, never dumped: the bytes are in the DB and the listing
  // hands over the DESCRIPTION an earlier reader recorded, so only a reader the description does
  // not satisfy pays to open the image again (user ruling q9ia45k).
  const listing = attachmentListing(await attachmentsForTask(db, task));
  if (listing !== '') console.log(listing);
  // Having just reviewed it, the reader is in the best position there is to say what it is about.
  for (const line of await topicIndexPromptLines(db, task)) console.log(line);
  console.log('Read-only: nothing was written.');
  return 0;
}

/**
 * `writes` — what THIS SESSION (or a named one) already wrote, newest first.
 *
 * SESSION, not worker: every worker a session spawns shares its `CLAUDE_CODE_SESSION_ID` (see
 * `resolveActor` for the measurement), so this log mixes the caller's writes with its siblings'
 * and its parent's. The page states that on every render, because the incident below turns on
 * trusting a row: "not here" still means "did not land", but "here" only means "someone in this
 * session landed it" — a worker whose parent ran `start` on its task sees that start in its log.
 *
 * The one question a worker killed mid-run cannot otherwise ask. Every other page in this protocol
 * renders CURRENT state, so "did my call land?" is only answerable where the operation happens to
 * show up in some listing — and the 2026-08-31 incident that produced this page needed five such
 * readings plus inference, then still got it wrong and re-sent, duplicating a task. See
 * `db/write-log.ts` for what is recorded and why it lives where it does.
 *
 * Read-only, and deliberately not filtered or paginated: the log is capped at `WRITE_LOG_LIMIT`
 * entries and swept by the session-state TTL, so the whole of it fits on screen and there is
 * nothing to page through.
 */
/**
 * What "not here" is allowed to mean — printed on EVERY render, empty log or not. Since
 * f3s4igjgv20lkld5dcd6: the page used to say flatly that an unlisted call
 * did not land, which drove a resumed worker to re-send a landed triage call and duplicate a
 * task's ACs. The boundary is exact because the log is instrumented at the ONE dispatch seam
 * (`withWriteLog`), which watches `db.query` and appends whenever a mutating statement resolves —
 * the single exclusion is `session_state` writes (this log itself, and other scratch machinery).
 */
const WRITE_LOG_COMPLETENESS =
  'COMPLETENESS — what silence means: every write into TRACKED table (task, message, context, ' +
  'note) appends here, because log is taken at single dispatch seam rather than page by ' +
  "page. One thing it never shows is call whose ONLY write was to protocol's scratch " +
  'table `session_state` — split gate holding its parts, transcript sweep marker, counter, ' +
  'and this log itself; those change nothing you could re-send. So tracked-state call that is ' +
  'not here did NOT land and should be re-sent; split gate that is not here may still be held.';

async function runWrites(db: Surreal, state: StepState): Promise<number> {
  const actor = state.actor ?? resolveActor();
  const entries = await readWriteLog(db, actor);
  console.log(stepLine({ page: 'writes', ...(state.actor === undefined ? {} : { actor }) }));
  console.log('');
  if (actor === UNATTRIBUTED_ACTOR && state.actor === undefined) {
    // Honest about the gap rather than inventing an id: nothing in this process names the caller,
    // so every unattributed call on this machine shares one log and the answer below is a mix.
    console.log(
      'No session id in this environment (CLAUDE_CODE_SESSION_ID is unset), so writes from every ' +
        'unattributed caller share one log — read entries below as "someone here", not "me".',
    );
  } else {
    // The grain, stated on every render: a subagent shares its parent's session id, so this log
    // is the session's — never one worker's. Said here rather than left to the doc comment
    // because the reader is a worker deciding whether to re-send a call.
    console.log(
      `${actor} is SESSION, not one worker: every worker it spawned and parent that ` +
        'spawned them write into this one log — read entries below as "this session", not "me".',
    );
  }
  if (entries.length === 0) {
    console.log(`No landed writes recorded for ${actor}.`);
    console.log(
      'Either nothing has been written under that actor, or its log aged out (7 days). Reading ' +
        'another actor: {"page":"writes","actor":"<session id>"}.',
    );
    // A resumed lane can find its own log empty while a predecessor's writes are filed intact
    // under a DIFFERENT session id (see recentWriteLogActors' doc comment) — name the actors that
    // wrote recently so a worker can check each before re-sending anything.
    const recent = await recentWriteLogActors(db, { exclude: actor });
    if (recent.length > 0) {
      console.log(
        'Other actors with recent write log (predecessor may be filed under one of these): ' +
          recent.map(r => `${r.actor} (${r.at})`).join(', '),
      );
    }
    console.log(WRITE_LOG_COMPLETENESS);
    console.log('Read-only: nothing was written.');
    return 0;
  }
  console.log(`Writes by ${actor} — ${entries.length} landed, NEWEST FIRST:`);
  // Width from the rows actually being printed, not a literal: a page name longer than the
  // longest one today would otherwise crowd the target column. Safe from `Math.max()`'s
  // `-Infinity` because the empty case returned above.
  const pageColumn = Math.max(...entries.map(entry => entry.page.length)) + 2;
  for (const entry of entries) console.log(writeLogRow(entry, pageColumn));
  if (entries.length >= WRITE_LOG_LIMIT)
    console.log(`  … log holds most recent ${WRITE_LOG_LIMIT}; anything older has fallen off.`);
  console.log('');
  console.log(
    'Each row is write that COMMITTED. One that is here landed, though it may be sibling ' +
      "worker's or parent's, so match page AND target before reading it as yours.",
  );
  console.log(WRITE_LOG_COMPLETENESS);
  console.log('Read-only: nothing was written.');
  return 0;
}

/** One `[<iso>]  <page>  → <target>  ⇒ <effect>` row. The target column is omitted, not faked,
 *  for a write that addresses no single short id (`archive-done` sweeps every done task at once);
 *  the effect clause is omitted for a row logged before it existed, or one where page+target
 *  already say everything. */
function writeLogRow(entry: WriteLogEntry, pageColumn: number): string {
  const target = entry.target === '' ? '' : `  → ${entry.target}`;
  const effect = entry.effect === undefined ? '' : `  ⇒ ${entry.effect}`;
  return `  [${entry.at}]  ${entry.page.padEnd(pageColumn, ' ')}${target}${effect}`;
}

/** A line the harness writes about itself when the board changes folder (`src/extension/index.ts`):
 *  echoed into a progress entry it tells a resuming worker nothing about the task (user, 2026-10-02). */
const ROUTINE_EVENT =
  /^(board switched to|switch to|folder tab (imported|created|activated|closed)\b)/i;

/** `progress` — append a timestamped entry to a task's handoff/work-done log (`work_log`),
 * DURING work, distinct from `enrich`'s freeform context and from the final `complete` stamp. The
 * gap this closes: a task left in-progress (session died, or handed to a fresh worker) used to
 * carry nothing about what was ACTUALLY accomplished so far — the next agent either redid
 * finished work or fabricated a "what's done" story. Never gates anything; purely additive. */
async function runProgress(db: Surreal, state: StepState): Promise<number> {
  const { task, error } = await resolveTask(db, state.task);
  if (!task)
    return promptError(
      { page: 'progress' },
      error ?? 'task not found.',
      'Send: {"page":"progress","task":"<short-id>","text":"<what was just accomplished>"}',
      '{"help":"progress"} = log real work-done, for handoff to whoever resumes this task.',
    );
  const sid = shortId(task.id);
  if (!state.text || state.text.trim() === '') {
    console.log(stepLine({ page: 'progress', task: sid }));
    console.log('');
    console.log(
      `Step: progress — log what you just ACTUALLY accomplished on ${sid} "${orderText(task)}" ` +
        '(not plan, not claim — done work). Add "text": "..." and re-send.',
    );
    // These lines are painted as MARKDOWN in the board's activity feed, same as every other prose
    // field, so the display format is part of the instruction and not a nicety — see {"help":"writing"}.
    console.log(
      'Rendered as markdown for human reader (short lines, "- " bullets, `backticks` for paths ' +
        'and commands): {"help":"writing"}.',
    );
    const { kept: log, hidden } = usefulLog(task.work_log ?? []);
    if (log.length > 0) {
      console.log('');
      console.log(`Work log so far (${log.length} entr${log.length === 1 ? 'y' : 'ies'}):`);
      for (const entry of log) console.log(`  ${entry}`);
      if (hidden > 0) console.log(`  ${hiddenLogLine(hidden)}`);
    }
    return 0;
  }
  if (ROUTINE_EVENT.test(state.text.trim()))
    return promptError(
      { page: 'progress', task: sid },
      'not logged: that is a harness event (a board switch or folder tab), not work done on the task.',
      'Log work done, a [finding] or a [decision] instead.',
    );
  // The harness's own line (a background command's output, `agent-runtime.ts` `onBackground`).
  // It is not the holder: the change notice and the moment rules stay for the worker.
  if (CLI.caller === 'host') {
    const entry = `[${new Date().toISOString()}] [harness] ${state.text.trim()}`;
    await appendWorkLog(db, task.id, entry);
    console.log(clampVerdict(`✓ logged progress on ${sid} "${orderText(task)}": ${entry}`));
    return 0;
  }
  // `progress` is the page a worker calls after every chunk of work, and under the VS Code harness
  // no push hook delivers the change notice — so this is where context another lane added mid-run
  // reaches the holder, instead of at `complete`'s refusal. The triage lane never holds the task,
  // so its call must not consume a notice meant for the worker.
  if (state.role !== 'triage') {
    await flushChangeNotice(db, task.id);
    pendingReviewLine(task, sid);
  }
  // USER, 2026-10-15 (note dxc87820): a validating task's log is the validator's — marked, so a
  // restarted validator tells its predecessor's progress from the worker's and goes on from it.
  // USER, 2026-10-20: the board's progress log names the lane of every line — the harness passes
  // it as `HARNESS_WORKER`, and `parseEntry` (`extension/activity.ts`) reads the mark back.
  const role = harnessRole();
  const lane = role === 'task' || role === 'triage' ? `[${role}] ` : '';
  const by = task.state === 'validating' ? '[validator] ' : lane;
  const entry = `[${new Date().toISOString()}] ${by}${state.text.trim()}`;
  await appendWorkLog(db, task.id, entry);
  console.log(clampVerdict(`✓ logged progress on ${sid} "${orderText(task)}": ${entry}`));
  if (state.role !== 'triage')
    for (const line of await momentLines(db, task, 'progress')) console.log(line);
  // End rules ride the first progress log of a run, so the first complete is not stopped to show
  // them. Measured 2026-10-21 (fqa9bwwhfvafao5qm5dw): 21 such stops in 10h, one extra turn each.
  if (state.role !== 'triage' && task.state === 'in_progress' && !momentShown(task, 'end')) {
    const rules = await momentLines(db, task, 'end');
    if (rules.length > 0) {
      await appendWorkLog(db, task.id, `[${new Date().toISOString()}] [moment end] rules shown`);
      for (const line of rules) console.log(line);
      console.log('Do them before complete — complete will not show them again.');
    }
  }
  // Token audit 9ptvq77m19ax5z6vxd5g: each turn re-reads the whole conversation so far and is billed for all of it,
  // so a turn holding only a progress call is one extra full read for one log line.
  console.log(PROGRESS_SAME_TURN);
  return 0;
}

/** Last line of every logged progress reply: the worker reads it just before its next turn. */
export const PROGRESS_SAME_TURN =
  'Next progress log: send it in SAME message as your next real tool call — ' +
  "easiest, same Bash command: `guide step '{...}'; <next command>`. " +
  'Why: each turn, model re-reads whole conversation so far and is billed for all of it. ' +
  'Turn with only progress log = one extra full read for one log line.';

/**
 * `handoff` — a worker whose own context has grown too large ends its session ON PURPOSE and asks
 * for a fresh one on the same task. The text is its last set of steps and findings, appended to
 * the work log as `[handoff] …` BEFORE the session ends, so nothing it knew is lost with it. The
 * task stays in_progress; the harness sees this page in the worker's step log and starts the
 * successor as a NEW session (not a `--resume` of this one), briefed with the task and the entire
 * log (`worker-sessions.ts`, `harness.ts`). Only a worker ever sends it: nothing in the harness
 * hands off on a worker's behalf, and no size threshold triggers it.
 */
async function runHandoff(db: Surreal, state: StepState): Promise<number> {
  const { task, error } = await resolveTask(db, state.task);
  if (!task)
    return promptError(
      { page: 'handoff' },
      error ?? 'task not found.',
      'Send: {"page":"handoff","task":"<short-id>","text":"<last steps, findings, and the next step>"}',
      '{"help":"handoff"} = end this session and continue task in fresh one.',
    );
  const sid = shortId(task.id);
  if (!state.text || state.text.trim() === '') {
    console.log(stepLine({ page: 'handoff', task: sid }));
    console.log('');
    console.log(
      `Step: handoff — ${sid} continues in FRESH session that starts from task and its work log alone. ` +
        'Add "text": what you did since your last log entry, what you found, and exact next step. ' +
        'Anything not in log is gone once you return.',
    );
    return 0;
  }
  const previous = (task.work_log ?? []).filter(e => HANDOFF_ENTRY.test(e)).at(-1);
  if (previous && sameNextStep(handoffText(previous), state.text)) {
    return promptError(
      { page: 'handoff', task: sid },
      'not handed off: this repeats previous handoff of this task — that worker stopped at same step, and its ' +
        'successor (you) did not get past it. Another fresh session would loop again.',
      'Only verification and commit left? Do not hand off: finish them now, past cap.',
      `Otherwise make what is left its own small task, which ends your run: {"page":"extend","task":"${sid}","ask":"<what is left>","verify":"<done-when>"}`,
    );
  }
  const files = (state.files ?? []).map(f => f.trim()).filter(Boolean);
  const read = files.length > 0 ? `${HANDOFF_READ}${files.join(', ')}` : '';
  const entry = `[${new Date().toISOString()}] [handoff] ${state.text.trim()}${read}`;
  await appendWorkLog(db, task.id, entry);
  console.log(clampVerdict(`✓ handed off ${sid} "${orderText(task)}": ${entry}`));
  console.log(
    'RETURN NOW. Do not start another step: next worker picks this task up in new session, ' +
      'briefed with task and every work-log entry.',
  );
  return 0;
}

const HANDOFF_ENTRY = /^\[[^\]]+\] \[handoff\] /;
/** Where a handoff entry's own text ends and the files its worker already read begin. */
const HANDOFF_READ = ' — already read: ';

function handoffText(entry: string): string {
  const text = entry.replace(HANDOFF_ENTRY, '');
  const cut = text.indexOf(HANDOFF_READ);
  return cut === -1 ? text : text.slice(0, cut);
}

/**
 * Two handoffs name the same next step: the words after their last "next", or the whole text when
 * it names none, overlap by at least 60%. OBSERVED 2026-10-03: task tixnnz6i went through 8 workers;
 * six handoffs in a row wrote "next: Storydeck build, tests, commit" and none of them got to it.
 */
function sameNextStep(a: string, b: string): boolean {
  const words = (text: string) => {
    const at = [...text.matchAll(/\bnext\b/gi)].at(-1)?.index;
    const tail = at === undefined ? text : text.slice(at + 4);
    return new Set(tail.toLowerCase().match(/[a-z0-9]+/g) ?? []);
  };
  const x = words(a);
  const y = words(b);
  if (x.size === 0 || y.size === 0) return false;
  const shared = [...x].filter(w => y.has(w)).length;
  return shared / (x.size + y.size - shared) >= 0.6;
}

const RESEARCH_PER_TASK = 3;
const RESEARCH_PER_RUN = 5;
const RESEARCH_GLOBAL = 6;

const researchLine = (r: ResearchRecord): string =>
  `  ${r.id} [${r.state}${r.state === 'answered' && !r.read ? ', unread' : ''}] ${r.question}`;

/**
 * `research` — a task spawns research records answered beside it, seeing only the context and
 * skills handed over. Records live on the task row (`TaskRecord.research`), so nothing that walks
 * tasks sees them. Without `question`/`id` it lists them.
 */
async function runResearch(db: Surreal, state: StepState): Promise<number> {
  const usage =
    'Send: {"page":"research","task":"<id>","question":"<what to find out>","context":"<all it needs>","skills":["<name>"]}';
  const { task, error } = await resolveTask(db, state.task);
  if (!task)
    return promptError(
      { page: 'research' },
      error ?? 'task not found.',
      usage,
      '{"help":"research"}',
    );
  const sid = shortId(task.id);
  const records = task.research ?? [];

  if (state.id) {
    const at = records.findIndex(r => r.id === state.id);
    if (at < 0)
      return promptError(
        { page: 'research', task: sid },
        `no research ${state.id} on ${sid}.`,
        usage,
      );
    const r = records[at];
    let next: ResearchRecord = r;
    if (state.answer?.trim() || state.failed?.trim()) {
      if (r.state !== 'running') {
        return promptError(
          { page: 'research', task: sid },
          `research ${r.id} is ${r.state}, not running.`,
          usage,
        );
      }
      next = state.answer?.trim()
        ? { ...r, state: 'answered', answer: state.answer.trim() }
        : { ...r, state: state.timedOut ? 'timed-out' : 'failed', answer: state.failed!.trim() };
      console.log(`✓ research ${r.id} is ${next.state}.`);
    } else {
      if (r.state !== 'running') next = { ...r, read: true };
      console.log(`research ${r.id} [${r.state}] on ${sid}`);
      console.log(`  question: ${r.question}`);
      console.log(`  context: ${r.context}`);
      console.log(`  skills: ${r.skills.length ? r.skills.join(', ') : 'none'}`);
      if (r.answer) console.log(`  ${r.state === 'answered' ? 'answer' : 'reason'}: ${r.answer}`);
    }
    if (next !== r)
      await updateTaskFields(db, task.id, {
        research: records.map((x, i) => (i === at ? next : x)),
      });
    return 0;
  }

  if (!state.question?.trim()) {
    if (state.context !== undefined || state.skills !== undefined) {
      return promptError({ page: 'research', task: sid }, '"question" is missing.', usage);
    }
    console.log(`${records.length} research record(s) on ${sid}`);
    for (const r of records) console.log(researchLine(r));
    return 0;
  }

  const question = state.question.trim();
  const norm = (q: string) => q.trim().toLowerCase();
  const same = records.find(r => r.state === 'running' && norm(r.question) === norm(question));
  if (same) {
    console.log(
      `research ${same.id} is already running on ${sid} for this question; no second one.`,
    );
    return 0;
  }
  if (task.state !== 'in_progress') {
    return promptError(
      { page: 'research', task: sid },
      `${sid} is ${task.state}; only an in-progress task spawns research.`,
      usage,
    );
  }
  const running = records.filter(r => r.state === 'running').length;
  if (running >= RESEARCH_PER_TASK) {
    return promptError(
      { page: 'research', task: sid },
      `${sid} already has ${RESEARCH_PER_TASK} running research records; read one back or wait for an answer first.`,
      usage,
    );
  }
  const runStart = task.started_at ? msOf(task.started_at) : 0;
  if (records.filter(r => Date.parse(r.created_at) >= runStart).length >= RESEARCH_PER_RUN) {
    return promptError(
      { page: 'research', task: sid },
      `${sid} spawned ${RESEARCH_PER_RUN} research records this run, the most one run may; do the rest yourself.`,
      usage,
    );
  }
  const [rows] = await db.query<[{ research?: ResearchRecord[] }[]]>(
    'SELECT research FROM task WHERE research != NONE',
  );
  const globalRunning = (rows ?? [])
    .flatMap(t => t.research ?? [])
    .filter(r => r.state === 'running').length;
  if (globalRunning >= RESEARCH_GLOBAL) {
    return promptError(
      { page: 'research', task: sid },
      `${RESEARCH_GLOBAL} research records already running tracker-wide; do it yourself or wait.`,
      usage,
    );
  }
  let id: string;
  do id = `r${Math.random().toString(36).slice(2, 8)}`;
  while (records.some(r => r.id === id));
  const record: ResearchRecord = {
    id,
    question,
    context: state.context?.trim() ?? '',
    skills: (state.skills ?? []).filter(s => typeof s === 'string' && s.trim()).map(s => s.trim()),
    state: 'running',
    read: false,
    created_at: new Date().toISOString(),
  };
  await updateTaskFields(db, task.id, { research: [...records, record] });
  console.log(
    `✓ research ${id} running on ${sid}. Keep working; read it later with {"page":"research","task":"${sid}","id":"${id}"}.`,
  );
  return 0;
}

/**
 * `defer` — the worker's way to wait: the task leaves the queue until a time or a condition, and
 * the worker returns. See `deferTask`.
 */
async function runDefer(db: Surreal, state: StepState): Promise<number> {
  const usage =
    'Send: {"page":"defer","task":"<id>","until":"<ISO time>","reason":"<what it waits for>","next":"<what to redo, then what>"} ' +
    '(or "on":"<condition>" instead of / beside "until")';
  const { task, error } = await resolveTask(db, state.task);
  if (!task)
    return promptError({ page: 'defer' }, error ?? 'task not found.', usage, '{"help":"defer"}');
  const sid = shortId(task.id);
  if (state.clear) {
    await resumeTask(db, task.id, state.reason?.trim() || 'resumed');
    console.log(`✓ ${sid} is no longer deferred; it is served again.`);
    return 0;
  }
  const on = typeof state.on === 'string' && state.on.trim() ? state.on.trim() : undefined;
  const until = state.until ? new Date(state.until) : undefined;
  if (until && Number.isNaN(until.getTime())) {
    return promptError(
      { page: 'defer', task: sid },
      `"until" is not a time: ${state.until}.`,
      usage,
    );
  }
  if (!until && !on)
    return promptError({ page: 'defer', task: sid }, 'nothing to wait for.', usage);
  // The host lifts only `mcp:*` conditions (`tendDeferred`); any other one holds the task forever.
  if (on && !/^mcp:\S+$/.test(on)) {
    return promptError(
      { page: 'defer', task: sid },
      `"on":"${on}" — nothing can clear it, so task would never be served again. ` +
        'Only clearable conditions: "mcp:<service>" (host lifts it once that service is usable) or "mcp:*". ' +
        'Waiting on anything else: "until":"<ISO time>", or a {"page":"question"} for the user.',
      usage,
    );
  }
  if (!state.reason?.trim())
    return promptError({ page: 'defer', task: sid }, '"reason" is missing.', usage);
  if (!state.next?.trim()) {
    return promptError(
      { page: 'defer', task: sid },
      '"next" missing: what to redo on return, then what follows. Next worker has only work log.',
      usage,
    );
  }
  if (task.state !== 'open' && task.state !== 'in_progress') {
    return promptError(
      { page: 'defer', task: sid },
      `${sid} is ${task.state}; only an open or in-progress task is deferred.`,
      usage,
    );
  }
  await deferTask(db, task.id, { until, on, reason: state.reason.trim(), next: state.next.trim() });
  const when = [until ? `until ${until.toISOString()}` : '', on ? `until "${on}" is cleared` : '']
    .filter(Boolean)
    .join(' and ');
  console.log(`✓ ${sid} deferred ${when}.`);
  console.log('RETURN NOW. Do not wait: task returns to queue by itself.');
  return 0;
}

/**
 * `ac` — record or VOID per-criterion verification DURING work. "complete"'s gate used to be the
 * only place a criterion could be verified, all-or-nothing at the end, so a worker that satisfied
 * AC 1+2 and was then interrupted left nothing behind but work_log prose and the resume re-verified
 * everything from scratch. Recording here persists `ac_checks` on the task as work progresses: the
 * work page shows the running tally, `complete` seeds its gate from the record (a criterion already
 * recorded as verified stays verified without being re-stated — the final call only fills what is
 * still open), and a later resume sees exactly which ACs still need work.
 *
 * VOIDING is the "mark uncomplete again" half: `{"ac":N,"unverify":true}` drops criterion N's
 * record, reopening it for verification, when something overturns the claim — rework broke it, or
 * a validator found the earlier check did not hold. Same entry shape as `complete`'s `acChecks`,
 * so an agent that already knows that habit knows this page. Entries pass the SAME
 * `acCheckProblem` gate `complete` uses, so a vacuously-worded check is refused here, at record
 * time, not discovered at completion.
 */
async function runAc(db: Surreal, state: StepState): Promise<number> {
  const { task, error } = await resolveTask(db, state.task);
  if (!task)
    return promptError(
      { page: 'ac' },
      error ?? 'task not found.',
      'Send: {"page":"ac","task":"<short-id>","acChecks":[{"ac":N,"checked":"<what you ran/read>","result":"<what it showed>"}]}',
      '{"help":"ac"} = record / void per-criterion verification, mid-work.',
    );
  const sid = shortId(task.id);
  const echo = {
    page: 'ac' as const,
    task: sid,
    ...(state.acChecks ? { acChecks: state.acChecks } : {}),
  };
  const criteria = taskCriteria(task);
  // On a validating task the caller is the validator: its records go to `validated_acs`, apart
  // from the builder's, so a restarted validator picks up where the last one stopped.
  const byValidator = task.state === 'validating';
  const field = byValidator ? 'validated_acs' : 'ac_checks';
  const current = new Map<number, AcCheck>((task[field] ?? []).map(e => [e.ac, { ...e }]));
  const checks = state.acChecks ?? [];
  if (checks.length === 0) {
    console.log(stepLine({ page: 'ac', task: sid }));
    console.log('');
    console.log(
      `Step: ac — record which criteria of ${sid} "${orderText(task)}" you have VERIFIED, mid-work.\n` +
        '  Record: {"page":"ac","task":"' +
        sid +
        '","acChecks":[{"ac":1,"checked":"<the command run / file+lines read>","result":"<what it showed>"}]}\n' +
        '  Void (something overturns it): {"page":"ac","task":"' +
        sid +
        '","acChecks":[{"ac":1,"unverify":true}]}',
    );
    console.log(renderAcVerificationBoard(criteria, current, new Map()));
    return 0;
  }
  for (const c of checks) {
    if (typeof c.ac !== 'number' || c.ac < 1 || c.ac > criteria.length) {
      return promptError(
        echo,
        `criteria index ${c.ac === undefined ? '(missing)' : c.ac} is out of range — ${sid} has ${criteria.length} criteri${
          criteria.length === 1 ? 'on' : 'a'
        }.`,
        `Use indices 1..${criteria.length}.`,
        '{"help":"complete"} = per-AC verification.',
      );
    }
  }
  for (const c of checks) {
    const n = c.ac;
    if (c.unverify) {
      current.delete(n);
      continue;
    }
    const problem = acCheckProblem(c);
    if (problem) {
      return promptError(
        echo,
        `criterion ${n} — "${criteria[n - 1]}" — was NOT recorded: ${problem}`,
        'Give what you ACTUALLY ran/read and what came back: {"ac":' +
          String(n) +
          ',"checked":"<the command run / file+lines read>","result":"<what it showed>"}. ' +
          'If you did not check it, do not write one.',
        '{"help":"complete"} = per-AC verification.',
      );
    }
    current.set(n, {
      ac: n,
      checked: c.checked,
      result: c.result,
      ...(c.exception !== undefined ? { exception: c.exception } : {}),
      ...wiringOf(c),
      ...acceptanceOf(c),
    });
  }
  await updateTaskFields(db, task.id, {
    [field]:
      current.size === 0
        ? undefined
        : [...current.values()].map(
            ({ ac, checked, result, subtask, exception, reachedFrom, noEntryPoint, ...rest }) => ({
              ac,
              checked: checked!,
              result: result!,
              ...(subtask ? { subtask } : {}),
              ...(exception !== undefined ? { exception } : {}),
              ...wiringOf({ reachedFrom, noEntryPoint }),
              ...acceptanceOf(rest),
            }),
          ),
  });
  for (const c of checks) {
    console.log(
      clampVerdict(
        `✓ ${sid} criterion ${c.ac} ${c.unverify ? 'returned to unverified' : byValidator ? 'marked verified' : 'proof recorded — only the validator marks it verified'}: "${criteria[c.ac - 1]}"`,
      ),
    );
  }
  console.log('');
  console.log(renderAcVerificationBoard(criteria, current, new Map()));
  console.log(
    `All criteria ${byValidator ? 'verified' : 'proven'}? finish through gate: {"page":"complete","task":"` +
      sid +
      `","evidence":"...","check":"<shell cmd, exit 0 = done>"} — already-recorded criteria keep their record; fill any that are still open.`,
  );
  return 0;
}

/**
 * `delete` — remove a task (and its subtree) after explicit confirmation.
 *
 * Blast radius, same structure and same reason as `runDeleteContext` below: the REFERENCE cascade
 * strips `blocked_by`/`related_to` on DELETE but reports nothing, so the referencing rows are read
 * FIRST only so the confirmation can state the blast radius and the receipt can name what was
 * unlinked. Two shapes of collateral, both invisible before: the tasks WAITING on the target
 * (`getBlockedBy` — the reverse lookup, i.e. the dependents) and the tasks cross-referencing it
 * via `related_to` (`getRelatedBy`).
 *
 * Computed over the WHOLE doomed set (`task` + `getDescendants`), because `deleteTaskDeep` takes
 * the subtree too — and edges INTERNAL to that set are excluded: a child blocking on its own
 * parent is not collateral, it is part of what was asked for. The receipt resolves
 * `DeleteResult.unblocked`'s bare full-record-id strings through `getTasksByIds` so it can print
 * titles, mirroring the completion flow's `N task(s) unblocked` lines.
 */
async function runDelete(db: Surreal, state: StepState): Promise<number> {
  if (!state.task)
    return promptError(
      { page: 'delete' },
      'no task specified.',
      'Add "task": "<short-id>" — delete never guesses target.',
      '{"help":"delete"} = remove task permanently.',
    );
  const task = await findTaskByShortId(db, state.task.replace(/^task:/, ''));
  if (!task)
    return promptError(
      { page: 'delete' },
      `task "${state.task}" not found.`,
      'Check short id. Use {"page":"chain"} to browse tasks.',
      '{"help":"delete"} = remove task permanently.',
    );
  const sid = shortId(task.id);
  const doomed = [task, ...(await getDescendants(db, task.id))];
  const doomedKeys = new Set(doomed.map(t => t.id.toString()));
  const dependents = await collectOutsideRefs(db, doomed, doomedKeys, getBlockedBy);
  const related = await collectOutsideRefs(db, doomed, doomedKeys, getRelatedBy);
  if (state.confirm !== true) {
    console.log(stepLine({ page: 'delete', task: sid }));
    console.log('');
    console.log(
      `Step: delete — ${sid} "${orderText(task)}" AND its whole subtree will be removed.`,
    );
    if (doomed.length > 1) console.log(`  ${doomed.length - 1} descendant(s) go with it.`);
    if (dependents.length === 0 && related.length === 0) {
      console.log('  No task outside this subtree blocks on it or cross-references it.');
    } else {
      if (dependents.length > 0) {
        console.log(`  ${dependents.length} task(s) blocked on it — their wait is broken:`);
        for (const t of dependents) console.log(`    ${shortId(t.id)}  "${orderText(t)}"`);
      }
      if (related.length > 0) {
        console.log(
          `  ${related.length} task(s) cross-reference it via related_to — link is stripped from each:`,
        );
        for (const t of related) console.log(`    ${shortId(t.id)}  "${orderText(t)}"`);
      }
    }
    // Every doomed row's EMBEDDED questions die with it (`deleteTaskDeep` removes the row, and
    // `TaskRecord.questions` lives ON the row) — intended, unlike merge, which CARRIES them; the
    // defect was that the preview never said so. Each UNANSWERED one is quoted before any write
    // because it is a parked USER decision, and the `move_to` command names the row that actually
    // holds it, which may be a descendant rather than the task the operator typed.
    const doomedQuestions = doomed.flatMap(t =>
      (t.questions ?? []).map(q => ({ owner: shortId(t.id), question: q })),
    );
    const doomedOpen = doomedQuestions.filter(entry => isUnresolved(entry.question));
    if (doomedOpen.length > 0) {
      console.log(
        `  ${doomedOpen.length} unanswered question(s) parked on this subtree are DESTROYED with ` +
          'it — these are USER decisions, and there is no undo:',
      );
      for (const { owner, question } of doomedOpen) {
        console.log(`    [?] ${question.id}: ${question.ask}`);
        console.log(
          `        worth keeping? move it off ${owner} FIRST: {"page":"question","task":"${owner}","question":"${question.id}","move_to":"<the task it is really about>"}`,
        );
      }
    }
    const doomedAnswered = doomedQuestions.length - doomedOpen.length;
    if (doomedAnswered > 0)
      console.log(
        `  ${doomedAnswered} answered question(s) go too — settled decision and evidence ` +
          'behind it are lost with row.',
      );
    console.log('Add "confirm":true and re-send to delete. Nothing is removed yet.');
    console.log(resendLine({ page: 'delete', task: sid, confirm: true }));
    return 0;
  }
  const result = await deleteTaskDeep(db, task.id);
  console.log(
    clampVerdict(
      `✓ deleted ${sid} "${orderText(task)}" (+${result.deleted.length - 1} descendant(s)).`,
    ),
  );
  const unblocked = await getTasksByIds(db, result.unblocked);
  if (unblocked.length > 0) {
    console.log(
      `${unblocked.length} task(s) unblocked — they waited only on ${sid}${
        doomed.length > 1 ? "'s subtree" : ''
      }:`,
    );
    for (const t of unblocked) console.log(`  ${shortId(t.id)}  "${orderText(t)}"`);
  }
  if (related.length > 0) {
    console.log(`${related.length} task(s) lost their related_to link to it:`);
    for (const t of related) console.log(`  ${shortId(t.id)}  "${orderText(t)}"`);
  }
  return 0;
}

/**
 * The `delete` page's blast-radius scan: runs one reverse lookup (`getBlockedBy` or
 * `getRelatedBy`) over every node of the doomed set and returns the referencing tasks that live
 * OUTSIDE it, deduplicated — a dependent waiting on two doomed nodes is one broken wait, and an
 * edge whose source is itself being deleted is not collateral at all.
 */
async function collectOutsideRefs(
  db: Surreal,
  doomed: TaskRecord[],
  doomedKeys: Set<string>,
  lookup: (db: Surreal, id: RecordId<'task'>) => Promise<TaskRecord[]>,
): Promise<TaskRecord[]> {
  const seen = new Set<string>();
  const out: TaskRecord[] = [];
  for (const node of doomed) {
    for (const ref of await lookup(db, node.id)) {
      const key = ref.id.toString();
      if (doomedKeys.has(key) || seen.has(key)) continue;
      seen.add(key);
      out.push(ref);
    }
  }
  return out;
}

/**
 * `delete-context` — remove ONE shared-context row after explicit confirmation.
 *
 * The context table had a write path ({"page":"discovery"} with no "task") and no removal path at
 * all, so a mistaken or junk entry was permanent. Deliberately a page of its own rather than a
 * target on `delete`: that page removes a task AND ITS WHOLE SUBTREE, and no spelling of a
 * context id may ever reach that cascade. This one deletes exactly the row it names.
 *
 * Cascade: `task.context_refs` is declared `REFERENCE ON DELETE THEN { UPDATE $this SET
 * context_refs -= $reference; }` (db/schema.ts), so the referencing tasks are cleaned up by the
 * delete itself — they are read FIRST only so the confirmation can state the blast radius and the
 * receipt can name what was unlinked.
 */
async function runDeleteContext(db: Surreal, state: StepState): Promise<number> {
  if (!state.context)
    return promptError(
      { page: 'delete-context' },
      'no context entry specified.',
      'Add "context": "<context short id>" — delete-context never guesses target.',
      '{"help":"delete-context"} = remove one shared-context row.',
    );
  const entry = await findContextByShortId(db, state.context);
  if (!entry)
    return promptError(
      { page: 'delete-context' },
      `context "${state.context}" not found.`,
      'Check id — it is one {"page":"discovery"} echoed when entry was written.',
      '{"help":"delete-context"} = remove one shared-context row.',
    );
  const sid = shortId(entry.id);
  const referencing = await getReferencingTasks(db, entry.id);
  if (state.confirm !== true) {
    console.log(stepLine({ page: 'delete-context', context: sid }));
    console.log('');
    console.log(`Step: delete-context — ${sid} will be removed from shared context table.`);
    console.log(`  "${clampNotice(entry.text)}"`);
    console.log(
      referencing.length === 0
        ? '  Referenced by no task.'
        : `  Referenced by ${referencing.length} task(s) — reference is stripped from each: ${referencing
            .map(id => shortId(id))
            .join(', ')}`,
    );
    console.log('Add "confirm":true and re-send to delete. Nothing is removed yet.');
    console.log(resendLine({ page: 'delete-context', context: sid, confirm: true }));
    return 0;
  }
  await deleteContext(db, entry.id);
  console.log(
    `✓ deleted context ${sid} "${clampNotice(entry.text)}"` +
      (referencing.length === 0 ? '.' : ` (unlinked from ${referencing.length} task(s)).`),
  );
  return 0;
}

/**
 * `supersede-context` — retire ONE shared-context row by naming the row that REPLACED it.
 *
 * The table could only accumulate. A row later found to be WRONG had two fates: stay, and keep
 * being taught as fact, or be deleted by `delete-context`, which destroys the evidence of what
 * was believed and why. So corrections were written as a SECOND row and both were served side by
 * side, indistinguishable — measured on `nav.lastSeenAt`, where the retracted row said "fixed,
 * file no task" while three tests were failing on it and a task was open. This is the third
 * state: the row survives as a record and stops being taught.
 *
 * Not confirmed like `delete-context`: nothing is destroyed, and `"clear": true` undoes it in one
 * call. The write itself is `db/context.ts`'s `supersedeContext` / `unsupersedeContext` — the
 * `supersedes` field lives on the NEWER row (that is the direction the schema's
 * `REFERENCE ON DELETE UNSET` cleans up), which is exactly why this page takes the OLD row as its
 * target: the reader who wants to retire something is holding the id of the row they distrust.
 */
async function runSupersedeContext(db: Surreal, state: StepState): Promise<number> {
  if (!state.context)
    return promptError(
      { page: 'supersede-context' },
      'no context entry specified.',
      'Add "context": "<short id of row being RETIRED>" — this page never guesses target.',
      '{"help":"supersede-context"} = retire shared-context row that newer one replaced.',
    );
  const entry = await findContextByShortId(db, state.context);
  if (!entry)
    return promptError(
      { page: 'supersede-context', context: state.context },
      `context "${state.context}" not found.`,
      'Check id — {"page":"context","query":"<a word from the row>"} prints it.',
      '{"help":"supersede-context"} = retire shared-context row that newer one replaced.',
    );
  const sid = shortId(entry.id);

  if (state.clear === true) {
    await unsupersedeContext(db, entry.id);
    console.log(stepLine({ page: 'supersede-context', context: sid, clear: true }));
    console.log(`✓ ${sid} is active again — nothing supersedes it, and flag is gone.`);
    console.log(`  "${clampNotice(entry.text)}"`);
    return 0;
  }

  if (!state.to)
    return promptError(
      { page: 'supersede-context', context: sid },
      'no replacement named.',
      'Add "to": "<short id of row that REPLACES it>" — row is never retired into thin ' +
        'air, since whole point is that flag names what to read instead. To undo an ' +
        'earlier marking send "clear": true.',
      '{"help":"supersede-context"} = retire shared-context row that newer one replaced.',
    );
  const replacement = await findContextByShortId(db, state.to);
  if (!replacement)
    return promptError(
      { page: 'supersede-context', context: sid, to: state.to },
      `context "${state.to}" not found.`,
      'Replacement must already exist — write it with {"page":"discovery"} first, then ' +
        'retire old row into it.',
      '{"help":"supersede-context"} = retire shared-context row that newer one replaced.',
    );
  if (replacement.id.toString() === entry.id.toString())
    return promptError(
      { page: 'supersede-context', context: sid },
      'row cannot supersede itself.',
      '"to" must name DIFFERENT row — one reader should believe instead of this one.',
      '{"help":"supersede-context"} = retire shared-context row that newer one replaced.',
    );

  const { repointed } = await supersedeContext(db, entry.id, replacement.id);
  const newSid = shortId(replacement.id);
  console.log(stepLine({ page: 'supersede-context', context: sid, to: newSid }));
  console.log(`✓ ${sid} superseded by ${newSid} — it stays readable, flagged on both sides.`);
  console.log(`  retired:  "${clampNotice(entry.text)}"`);
  console.log(`  replaces: "${clampNotice(replacement.text)}"`);
  if (repointed > 0) {
    console.log(
      `  ${repointed} task(s) that cited ${sid} now cite ${newSid} — task is never briefed ` +
        'from row flagged "do not act on it", and replacement does not sit unreferenced.',
    );
  }
  console.log(
    `  Undo: {"page":"supersede-context","context":"${sid}","clear":true}` +
      (repointed > 0 ? ' — clears flag only; moved references stay moved.' : ''),
  );
  return 0;
}

/**
 * `correct-context` — mark ONE shared-context row as stale on ONE point by naming the row that
 * corrects it, WITHOUT retracting the rest of it.
 *
 * `supersede-context` is the whole-row instrument: the row it retires prints "do not act on it"
 * and sorts below every live match. Applied to a row that is right except on one sentence, that
 * retracts everything in it that is still true — so it was not applied at all. Two rows were
 * measured in exactly that state (a PROCESS NOTE claiming no context row can be superseded, and
 * a paragraph calling the supersede trio "unwired"), both still rendering as fully correct, with
 * the correction already written as a third row that nothing connected to them. A reader who
 * found either stale row first was told nothing.
 *
 * So this page annotates instead of retiring: the row stays live, stays among the live matches,
 * keeps every task reference (nothing is repointed — it is still the right row to be briefed
 * from), and gains one line naming what overturned one part of it. The correction row gains the
 * mirror line, so a reader who finds only the fix learns which rows it applies to.
 *
 * The target is the STALE row, matching `supersede-context`: the reader who wants to flag
 * something is holding the id of the row they distrust. `"clear": true` needs `"to"` as well,
 * unlike `supersede-context` — the relation is many-valued, so dropping "the" correction would be
 * ambiguous on a row that has more than one.
 */
async function runCorrectContext(db: Surreal, state: StepState): Promise<number> {
  if (!state.context)
    return promptError(
      { page: 'correct-context' },
      'no context entry specified.',
      'Add "context": "<short id of row that is stale on ONE point>" — this page never ' +
        'guesses target.',
      '{"help":"correct-context"} = flag one part of shared-context row as corrected, without ' +
        'retiring row.',
    );
  const entry = await findContextByShortId(db, state.context);
  if (!entry)
    return promptError(
      { page: 'correct-context', context: state.context },
      `context "${state.context}" not found.`,
      'Check id — {"page":"context","query":"<a word from the row>"} prints it.',
      '{"help":"correct-context"} = flag one part of shared-context row as corrected, without ' +
        'retiring row.',
    );
  const sid = shortId(entry.id);

  if (!state.to)
    return promptError(
      { page: 'correct-context', context: sid },
      'no correcting row named.',
      'Add "to": "<short id of row that CORRECTS it>" — flag exists to name what to ' +
        'read instead on that one point, so it is never raised into thin air. Whole row wrong? ' +
        'That is {"page":"supersede-context"}.',
      '{"help":"correct-context"} = flag one part of shared-context row as corrected, without ' +
        'retiring row.',
    );
  const correction = await findContextByShortId(db, state.to);
  if (!correction)
    return promptError(
      { page: 'correct-context', context: sid, to: state.to },
      `context "${state.to}" not found.`,
      'Correcting row must already exist — write it with {"page":"discovery"} first, then ' +
        'point stale row at it.',
      '{"help":"correct-context"} = flag one part of shared-context row as corrected, without ' +
        'retiring row.',
    );
  const newSid = shortId(correction.id);
  if (correction.id.toString() === entry.id.toString())
    return promptError(
      { page: 'correct-context', context: sid },
      'row cannot correct itself.',
      '"to" must name DIFFERENT row — one that overturned one part of this one.',
      '{"help":"correct-context"} = flag one part of shared-context row as corrected, without ' +
        'retiring row.',
    );

  if (state.clear === true) {
    await uncorrectContext(db, entry.id, correction.id);
    console.log(stepLine({ page: 'correct-context', context: sid, to: newSid, clear: true }));
    console.log(`✓ ${sid} is no longer flagged as partly corrected by ${newSid}.`);
    console.log(`  "${clampNotice(entry.text)}"`);
    console.log(
      '  Any OTHER correction on that row is untouched — relation is many-valued, so this ' +
        'clears exactly one pair you named.',
    );
    return 0;
  }

  await correctContext(db, entry.id, correction.id);
  console.log(stepLine({ page: 'correct-context', context: sid, to: newSid }));
  console.log(
    `✓ ${sid} is flagged "partly corrected by ${newSid}" — it stays LIVE, keeps its task ` +
      'references and is not demoted; only corrected part is retracted.',
  );
  console.log(`  partly stale: "${clampNotice(entry.text)}"`);
  console.log(`  corrects it:  "${clampNotice(correction.text)}"`);
  console.log(
    `  Both sides say it: ${newSid} now reads "partly corrects ${sid}", so reader who finds ` +
      'only one of them is told about other.',
  );
  console.log(`  Read it back: {"page":"context","query":"<a word of ${sid}'s text>"}.`);
  console.log(
    `  Undo: {"page":"correct-context","context":"${sid}","to":"${newSid}","clear":true}.` +
      ' Whole row wrong instead? {"page":"supersede-context"} retires it.',
  );
  return 0;
}

/**
 * `link-context` — cite an EXISTING shared-context row from a task (and, with `"clear": true`,
 * stop citing it).
 *
 * The context table had a write path ({"page":"discovery"} with no "task"), a read path
 * ({"page":"context"}) and a removal path ({"page":"delete-context"}) — and no way to CITE a row
 * that already existed. `db/context.ts`'s `linkContext` was reachable only from test seeding and
 * from `supersedeContext`'s repoint, so `task.context_refs` had no live write path at all.
 * Measured on the live table 2026-08-31: of 123 rows only 53 were referenced by any task, and the
 * other 70 — every row `discovery` had ever written, since a row is born unreferenced — were
 * ticking down a 1000-tick orphan counter toward deletion, including the only live row of the
 * a client app's working-rules chain at `orphan countdown 995`. Recording a finding therefore scheduled
 * it for deletion, and nothing a worker could send could take it off that clock.
 *
 * A page of its own rather than a "link" field on {"page":"context"}: that page is documented and
 * tested as READ-ONLY in four modes ("Nothing here writes — the ids are the whole payload"), and
 * this is the family `delete-context`/`supersede-context` already established, keyed on the same
 * "context" field. (The bare name `link` was unavailable — it is a triage verb.)
 *
 * The inverse ships with it, not as speculation but because the write is otherwise irreversible
 * by anything short of `delete-context`, which destroys the row for every other task too;
 * `unlinkContext` already existed unexposed, and re-arms the countdown only if NO other task
 * still cites the row.
 *
 * Idempotent: `linkContext` dedupes and re-clears the counter, so a repeat is a no-op that says
 * so — an agent re-sending the STEP echo must not double-cite or see a spurious failure.
 *
 * REFUSES a retired row rather than silently redirecting: {"page":"context"} flags a superseded
 * row "do not act on it", and the whole point of `supersedeContext`'s repoint is that no task
 * cites one. Following the chain forward automatically would cite a row the caller never named;
 * so the chain is walked only to NAME the live row in the refusal, and the caller re-sends.
 */
async function runLinkContext(db: Surreal, state: StepState): Promise<number> {
  if (!state.task)
    return promptError(
      { page: 'link-context' },
      'no task specified.',
      'Add "task": "<task short id>" — this page never guesses which task cites row.',
      '{"help":"link-context"} = cite existing shared-context row from task.',
    );
  if (!state.context)
    return promptError(
      { page: 'link-context', task: state.task },
      'no context entry specified.',
      'Add "context": "<context short id>" — {"page":"context","query":"<a word from it>"} ' +
        'prints ids.',
      '{"help":"link-context"} = cite existing shared-context row from task.',
    );
  const task = await findTaskByShortId(db, state.task.replace(/^task:/, ''));
  if (!task)
    return promptError(
      { page: 'link-context', task: state.task, context: state.context },
      `task "${state.task}" not found.`,
      'Check short id — {"page":"search","query":"..."} finds it.',
      '{"help":"link-context"} = cite existing shared-context row from task.',
    );
  const entry = await findContextByShortId(db, state.context);
  if (!entry)
    return promptError(
      { page: 'link-context', task: state.task, context: state.context },
      `context "${state.context}" not found.`,
      'This page only attaches rows that ALREADY exist — write new finding with ' +
        '{"page":"discovery","text":"..."} first (it echoes id).',
      '{"help":"link-context"} = cite existing shared-context row from task.',
    );
  const sid = shortId(entry.id);
  const tid = shortId(task.id);
  const cites = (task.context_refs ?? []).some(r => r.toString() === entry.id.toString());

  if (state.clear === true) {
    if (!cites) {
      console.log(stepLine({ page: 'link-context', task: tid, context: sid, clear: true }));
      console.log(`✓ ${tid} already does not cite ${sid} — nothing changed.`);
      return 0;
    }
    await unlinkContext(db, task.id, entry.id);
    console.log(stepLine({ page: 'link-context', task: tid, context: sid, clear: true }));
    const left = await getReferencingTasks(db, entry.id);
    console.log(`✓ ${tid} no longer cites ${sid} "${clampNotice(entry.text)}".`);
    console.log(
      left.length === 0
        ? '  No task references it now — its orphan countdown has restarted at 1000. Re-cite it ' +
            `with {"page":"link-context","task":"<id>","context":"${sid}"} to stop clock.`
        : `  Still referenced by ${left.length} task(s): ${left.map(id => shortId(id)).join(', ')}.`,
    );
    return 0;
  }

  // Walk the supersede chain FORWARD to its live head, so a refusal can name the row to use.
  const index = await loadContextRelationIndex(db);
  const retiredBy = index.retiredBy.get(sid);
  if (retiredBy !== undefined) {
    const seen = new Set([sid]);
    let live = retiredBy;
    while (!seen.has(live)) {
      seen.add(live);
      const next = index.retiredBy.get(live);
      if (next === undefined) break;
      live = next;
    }
    return promptError(
      // The echo keeps the RETIRED id the caller actually reached for — see `resendLine`. The
      // substitute rides its own line: swapping it in here made the echo, which is what a work
      // log quotes, claim the LIVE row was cited when the stale one was.
      { page: 'link-context', task: tid, context: sid },
      `${sid} is SUPERSEDED — task is never briefed from row flagged "do not act on it".`,
      `Cite ${live} instead: it is live row that replaced it.\n  ${resendLine({
        page: 'link-context',
        task: tid,
        context: live,
      })}`,
      '{"help":"link-context"} = cite existing shared-context row from task.',
    );
  }

  await linkContext(db, task.id, entry.id);
  const referencing = await getReferencingTasks(db, entry.id);
  console.log(stepLine({ page: 'link-context', task: tid, context: sid }));
  console.log(
    cites
      ? `✓ ${tid} already cites ${sid} — nothing changed.`
      : clampVerdict(`✓ ${tid} "${orderText(task)}" now cites ${sid}.`),
  );
  console.log(`  "${clampNotice(entry.text)}"`);
  console.log(
    `  Referenced by ${referencing.length} task(s) — no orphan countdown runs on row task cites.`,
  );
  console.log(`  Read it back: {"page":"context","task":"${tid}"}.`);
  console.log(`  Undo: {"page":"link-context","task":"${tid}","context":"${sid}","clear":true}.`);
  return 0;
}

/** How rows relate to each other, both directions per relation — read ONCE per render, since
 * `listSupersededContexts` / `listContextCorrections` each scan the whole table and every printed
 * row needs the same answer. */
interface ContextRelationIndex {
  /** short id of a RETIRED row → short id of the row that replaced it. */
  retiredBy: Map<string, string>;
  /** short id of a REPLACEMENT row → short id of the row it retired. */
  replaces: Map<string, string>;
  /** short id of a PARTLY-STALE row → the row(s) that correct it on one point. Many, because a
   * row can be wrong on more than one sentence and each fix is a separate finding. */
  correctedBy: Map<string, string[]>;
  /** short id of a CORRECTING row → the row(s) it partly corrects. */
  correctsRows: Map<string, string[]>;
}

/** Push into a many-valued relation map, deduped. */
function addRelation(map: Map<string, string[]>, key: string, value: string): void {
  const existing = map.get(key) ?? [];
  if (!existing.includes(value)) map.set(key, [...existing, value]);
}

async function loadContextRelationIndex(db: Surreal): Promise<ContextRelationIndex> {
  const pairs = await listSupersededContexts(db);
  const correctedBy = new Map<string, string[]>();
  const correctsRows = new Map<string, string[]>();
  for (const c of await listContextCorrections(db)) {
    addRelation(correctedBy, shortId(c.stale.id), shortId(c.correctedBy.id));
    addRelation(correctsRows, shortId(c.correctedBy.id), shortId(c.stale.id));
  }
  return {
    retiredBy: new Map(pairs.map(p => [shortId(p.old.id), shortId(p.supersededBy.id)])),
    replaces: new Map(pairs.map(p => [shortId(p.supersededBy.id), shortId(p.old.id)])),
    correctedBy,
    correctsRows,
  };
}

/** One row as a READER needs it: its own short id (exactly what {"page":"delete-context"} takes),
 * which tasks reference it, whether it is on an orphan countdown, whether it has been RETIRED (or
 * is itself a retirement), and its FULL text — never clamped, since a finding you have to go
 * elsewhere to finish reading is the state this page exists to end.
 *
 * Both relations are printed on BOTH sides, first, and each side NAMES the other: a reader who
 * found only the retracted row is told what to read instead, and a reader who found only the
 * correction is told what it overturned. Nobody has to know that superseding exists to benefit.
 *
 * A PARTIAL correction reads differently from a retirement on purpose — "partly corrected by <id>
 * — the rest of this row stands" — because the row is not retracted: it is still live, still
 * sorted among the live matches, and still the row a task should be briefed from.
 */
async function contextEntryBlock(
  db: Surreal,
  entry: ContextRecord,
  index: ContextRelationIndex,
  note?: string,
): Promise<string> {
  const referencing = await getReferencingTasks(db, entry.id);
  const sid = shortId(entry.id);
  const retiredBy = index.retiredBy.get(sid);
  const replaces = index.replaces.get(sid);
  const correctedBy = index.correctedBy.get(sid);
  const corrects = index.correctsRows.get(sid);
  const head = [
    `  ${sid}`,
    ...(retiredBy ? [`SUPERSEDED by ${retiredBy} — retracted, do not act on it`] : []),
    ...(replaces ? [`supersedes ${replaces}`] : []),
    ...(correctedBy
      ? [`partly corrected by ${correctedBy.join(', ')} — rest of this row stands`]
      : []),
    ...(corrects ? [`partly corrects ${corrects.join(', ')}`] : []),
    ...(note ? [note] : []),
    referencing.length === 0
      ? 'referenced by no task'
      : `referenced by ${referencing.length} task(s): ${referencing.map(id => shortId(id)).join(', ')}`,
    // A row on either end of a `supersedes` or a `corrects` pointer is exempt from the countdown
    // (`contextsExemptFromOrphanCountdown` in db/tasks.ts), and the exemption FREEZES an existing
    // counter rather than clearing it, so live rows keep a stale number that no longer ticks. Say
    // so instead of printing "orphan countdown 841" at a reader who would read it as ticking —
    // that number was the whole reason to believe a correcting row was on its way to deletion.
    ...(entry.counter !== undefined
      ? [
          retiredBy !== undefined ||
          replaces !== undefined ||
          correctedBy !== undefined ||
          corrects !== undefined
            ? `countdown frozen at ${entry.counter} — one end of correction/retirement, not orphan`
            : `orphan countdown ${entry.counter}`,
        ]
      : []),
  ].join('  · ');
  const body = entry.text
    .split('\n')
    .map(line => `      ${line}`)
    .join('\n');
  return `${head}\n${body}`;
}

/**
 * Print rows + the removal handoffs. Nothing here writes — the ids are the whole payload.
 *
 * DEMOTED, NOT SUPPRESSED, and not merely annotated: a retired row sinks below every live row in
 * the result set but is still printed in full. Suppressing it would make the retraction
 * unfindable by the very words the wrong belief was recorded in — which is how a reader who was
 * taught it elsewhere learns it was overturned — and would re-create `delete-context`'s
 * evidence-destroying outcome by other means. Annotation alone is not enough either: a hurried
 * reader stops at the first match, so the retracted row must not BE the first match.
 *
 * A PARTIALLY corrected row is NOT demoted: only `retiredBy` decides the order. Sinking it would
 * retract the parts of it that are still true, which is exactly the outcome that left two
 * known-stale rows unmarked rather than superseded.
 */
async function printContextEntries(
  db: Surreal,
  rows: { entry: ContextRecord; note?: string }[],
): Promise<void> {
  const index = await loadContextRelationIndex(db);
  const retired = (row: { entry: ContextRecord }) => index.retiredBy.has(shortId(row.entry.id));
  const ordered = [...rows.filter(r => !retired(r)), ...rows.filter(retired)];
  for (const row of ordered) console.log(await contextEntryBlock(db, row.entry, index, row.note));
  console.log('');
  console.log('Remove one: {"page":"delete-context","context":"<id above>"} (preview first).');
  console.log(
    'Retract one without losing it: {"page":"supersede-context","context":"<retracted id>",' +
      '"to":"<id that replaces it>"}.',
  );
  console.log(
    'Stale on ONE point only: {"page":"correct-context","context":"<partly stale id>",' +
      '"to":"<id that corrects it>"} — annotates it, does not retract or demote it.',
  );
}

/**
 * `{"page":"context","view":"duplicates"}` — the pairs of shared-context rows that say the same
 * thing, which is the one question the table could not answer about ITSELF.
 *
 * Two things this prints that a bare pair list would not. (1) HOW MANY ROWS WERE SCANNED:
 * `findNearDuplicateContextPairs` is brute-force O(n²) with no LIMIT inside it, so "limit" can
 * only bound the REPORTED pairs — a reader who is not told the scan was whole-table would read a
 * truncated report as a clean table. (2) A row whose `embedding` is NONE cannot be compared at
 * all (`hasContextEmbedding`), and those rows are counted OUT LOUD rather than silently dropped:
 * on an upgraded store they are invisible to this view forever, and that is a fact about the
 * report, not a detail.
 *
 * The follow-through is `supersede-context`, NOT a merge or a delete: it repoints every task
 * reference onto the keeper AND leaves the `supersedes` pointer plus the frozen orphan counter
 * that make the retirement auditable (`contextsExemptFromOrphanCountdown`). The OLDER half is the
 * one offered for retirement — a duplicate written later is the one the writer had in hand.
 */
async function printContextDuplicates(
  db: Surreal,
  state: StepState,
  limit: number,
): Promise<number> {
  // Counted in the database, not by filtering a full table read: the column the count is ABOUT is
  // the 384-float `embedding`, and `listContexts` omits it precisely so no page ships it.
  const { scannable: scanned, total } = await countScannableContexts(db);
  const unscannable = total - scanned;
  const pairs = await findNearDuplicateContextPairs(db);
  const shown = pairs.slice(0, limit);

  console.log(
    stepLine({
      page: 'context',
      view: state.view,
      ...(state.limit !== undefined ? { limit } : {}),
    }),
  );
  console.log('');
  const scannedLine =
    `Scanned ${scanned} of ${total} shared-context row(s)` +
    (unscannable > 0 ? ` — ${unscannable} carry no embedding and cannot be compared.` : '.');
  if (shown.length === 0) {
    console.log('No two shared-context rows are near-duplicates (cosine ≥ 0.85).');
    console.log(scannedLine);
    return 0;
  }
  console.log(`${pairs.length} near-duplicate pair(s), most alike first:`);
  for (const pair of shown) {
    // `olderFirst` and not an inline `<=` on the two `created_at` fields — they are ISO strings
    // at run time and compare lexicographically, which inverted these labels once per ~10 runs.
    const [older, newer] = olderFirst(pair);
    const olderSid = shortId(older.id);
    const newerSid = shortId(newer.id);
    console.log('');
    console.log(`  ${olderSid} ~ ${newerSid}  similarity ${pair.similarity.toFixed(2)}`);
    console.log(`    older ${olderSid}: "${clampNotice(older.text)}"`);
    console.log(`    newer ${newerSid}: "${clampNotice(newer.text)}"`);
    console.log(
      `    {"page":"supersede-context","context":"${olderSid}","to":"${newerSid}"}` +
        ' — retires older, keeps its task references.',
    );
  }
  console.log('');
  console.log(scannedLine);
  if (pairs.length > shown.length) {
    console.log(`… ${pairs.length - shown.length} more pair(s) — raise "limit" (now ${limit}).`);
  }
  console.log('Read either row in full first: {"page":"context","query":"<a word from it>"}.');
  return 0;
}

/**
 * `context` — READ the shared context table. The write side is {"page":"discovery"} with no
 * "task"; until this page there was no read side at all.
 *
 * Discovery echoed a new row's short id exactly ONCE, and the only consumer of that id was
 * `delete-context`. So the moment the writing session's scrollback was gone the row was
 * unreachable — 89 rows were in that state when this page was written, findings recorded all
 * cycle into a sink nothing could read back. Task rendering was no better: `display.ts` shows a
 * `[+N ctx]` COUNT marker and never the text.
 *
 * Four ways in, all read-only:
 *   "query"             — the rows whose text CONTAINS the query, then `searchContext`'s semantic
 *                         neighbours (see the note at that branch for why both).
 *   "task"              — the rows behind that task's `context_refs`, in array order
 *                         (`getContexts`), i.e. what the `[+N ctx]` marker is hiding.
 *   "view":"orphaned"   — `listCountingDownContexts`: rows no task references any more, ticking
 *                         toward expiry, closest first — the pool `delete-context` is aimed at.
 *   "view":"duplicates" — `findNearDuplicateContextPairs`: the pairs that say the same thing
 *                         (cosine ≥ 0.85 over the stored embeddings), most alike first, each with
 *                         the `supersede-context` call that retires the older half.
 *   nothing             — the newest "limit" rows of the whole table.
 */
async function runContext(db: Surreal, state: StepState): Promise<number> {
  const limit = typeof state.limit === 'number' && state.limit > 0 ? state.limit : 20;

  if (state.task !== undefined) {
    const task = await findTaskByShortId(db, state.task.replace(/^task:/, ''));
    if (!task)
      return promptError(
        { page: 'context', task: state.task },
        `task "${state.task}" not found.`,
        'Check short id, or drop "task" to read whole shared context table.',
        '{"help":"context"} = read shared context table.',
      );
    const entries = await getContexts(db, task.context_refs ?? []);
    console.log(stepLine({ page: 'context', task: shortId(task.id) }));
    console.log('');
    if (entries.length === 0) {
      console.log(`${shortId(task.id)} "${orderText(task)}" references no shared-context row.`);
      return 0;
    }
    console.log(
      `${shortId(task.id)} "${orderText(task)}" — ${entries.length} shared-context row(s):`,
    );
    await printContextEntries(
      db,
      entries.map(entry => ({ entry })),
    );
    return 0;
  }

  const query = state.query?.trim() ?? '';
  if (query !== '') {
    // Two passes on purpose. `searchContext` ranks by MEANING, which is the wrong instrument for
    // a reader who remembers one distinctive word out of a row's body (and it can only rank what
    // the embedding captured). The literal pass guarantees that a word which IS in the text finds
    // its row; the semantic pass then adds the rows that merely mean the same thing.
    const needle = query.toLowerCase();
    const literal = (await listContexts(db)).filter(c => c.text.toLowerCase().includes(needle));
    const exact = new Set(literal.map(c => c.id.toString()));
    // Only FIVE neighbours by default (`searchContext`'s own documented k), not `limit`: a KNN
    // operator returns its k nearest rows whatever their score, and a context row prints its full
    // text — so a 20-neighbour default buries the exact matches under pages of 0.14-similarity
    // prose. Exact matches are never capped this way; an explicit "limit" widens both halves.
    const semanticK = typeof state.limit === 'number' && state.limit > 0 ? state.limit : 5;
    const semantic = await searchContext(db, query, semanticK);
    const rows: { entry: ContextRecord; note?: string }[] = [
      ...literal.map(entry => ({ entry, note: 'exact match' })),
      ...semantic
        .filter(r => !exact.has(r.entry.id.toString()))
        .map(r => ({ entry: r.entry, note: `similarity ${r.similarity.toFixed(2)}` })),
    ].slice(0, limit);
    console.log(
      stepLine({ page: 'context', query, ...(state.limit !== undefined ? { limit } : {}) }),
    );
    console.log('');
    if (rows.length === 0) {
      console.log(`No shared-context row matches "${query}".`);
      console.log('{"page":"context"} lists table itself.');
      return 0;
    }
    console.log(`${rows.length} shared-context row(s) matching "${query}":`);
    await printContextEntries(db, rows);
    return 0;
  }

  if (state.view === ContextView.duplicates) return await printContextDuplicates(db, state, limit);

  const orphanedOnly = state.view === ContextView.orphaned;
  // `CONTEXT_ORPHAN_COUNTER` as the horizon is every counting-down row by construction — that is
  // the value orphaning stamps — so the orphaned view still sees its whole subject, and it sees it
  // through the same indexed range every other countdown read uses.
  const all = orphanedOnly
    ? await listCountingDownContexts(db, CONTEXT_ORPHAN_COUNTER)
    : await listContexts(db);
  const shown = all.slice(0, limit);
  // `limit` rides in the echo: the "N more" line below tells the reader to raise it, and the STEP
  // line is what they re-send.
  console.log(
    stepLine({
      page: 'context',
      ...(orphanedOnly ? { view: state.view } : {}),
      ...(state.limit !== undefined ? { limit } : {}),
    }),
  );
  console.log('');
  if (shown.length === 0) {
    console.log(
      orphanedOnly
        ? 'No shared-context row is counting down — every row is still referenced by task.'
        : 'Shared context table is empty.',
    );
    return 0;
  }
  console.log(
    orphanedOnly
      ? `${all.length} orphaned shared-context row(s), closest to expiry first:`
      : `${all.length} shared-context row(s), newest first:`,
  );
  await printContextEntries(
    db,
    shown.map(entry => ({ entry })),
  );
  if (all.length > shown.length) {
    console.log(
      `… ${all.length - shown.length} more — raise "limit" (now ${limit}) or narrow with "query".`,
    );
  }
  return 0;
}

/**
 * `skills` — skills by tag (`skills-page.ts`). Workers read; the host writes the catalog and
 * built-in descriptions (`src/extension/skill-tags.ts`) and asks for a tagging task; the task-lane
 * worker on that task writes the tags. Host calls answer in JSON, since only host code reads them.
 */
async function runSkills(db: Surreal, state: StepState): Promise<number> {
  if (state.catalog) {
    const untagged = await syncSkills(db, state.catalog);
    console.log(JSON.stringify({ untagged, tags: await listTagDescriptions(db) }));
    return 0;
  }
  if (state.fileTagTask) {
    const count = (await listSkills(db)).filter(r => !r.tags).length;
    const open = await openTaggingTask(db);
    // Ranked first: lanes find skills by tag, so every task served before it works blind. Audit
    // 6guqongt, 2026-10-22: unranked, it sat behind the UI tasks that needed its skills.
    const tagFirst = async (id: RecordId<'task'>) => {
      if ((await getTask(db, id))?.priority === undefined)
        await prioritizeTask(
          db,
          id,
          { first: true },
          'untagged skills stay hidden from every lane until this lands',
        );
    };
    if (count === 0 || open) {
      if (count && open) await tagFirst(open as RecordId<'task'>);
      console.log(JSON.stringify({ task: count && open ? shortId(open) : null }));
      return 0;
    }
    const created = await insertTask(db, {
      ...taggingTask(count),
      state: 'open',
      tags: [TAGGING_TASK_TAG],
    });
    await tagFirst(created.id);
    console.log(JSON.stringify({ task: shortId(created.id) }));
    return 0;
  }
  if (state.tagged || state.meanings || state.tagDescriptions) {
    const meanings = { ...state.meanings, ...state.tagDescriptions };
    const stored = await storeSkillTags(db, state.tagged ?? {}, meanings);
    const left = (await listSkills(db)).filter(r => !r.tags).length;
    console.log(`✓ wrote ${stored} skill(s). Untagged left: ${left}.`);
    return 0;
  }
  const only = state.only ? new Set(state.only) : undefined;
  // `tags: []` = the model is never offered the skill: no lane can use it, so no read shows it.
  const rows = (await listSkills(db)).filter(
    r => (!only || only.has(r.name)) && r.tags?.length !== 0,
  );
  if (state.untagged) {
    console.log(stepLine({ page: 'skills', untagged: true }));
    console.log('');
    console.log(untaggedSkills(rows, await listTagDescriptions(db)));
    return 0;
  }
  const tags = state.tags === undefined ? [] : [state.tags].flat();
  console.log(
    stepLine({
      page: 'skills',
      ...(tags.length ? { tags } : {}),
      ...(state.search ? { search: state.search } : {}),
      ...(state.all ? { all: true } : {}),
    }),
  );
  console.log('');
  if (tags.length) console.log(skillsForTags(rows, tags, await listTagDescriptions(db)));
  else if (state.search) console.log(searchSkills(rows, state.search));
  else if (state.all) console.log(allSkills(rows));
  else console.log(skillsBrief(rows) || 'No skills on file.');
  return 0;
}

/**
 * `expiring` — the pre-warning the countdown never had: everything a deletion counter is running
 * out on, in ONE read-only listing, closest to expiry first.
 *
 * A PAGE and not a `view` on `context` because the pool spans TWO tables and one cliff.
 * `{"page":"context","view":"orphaned"}` already showed the context half; nothing showed the task
 * half, and both halves tick on the SAME event — `completeTask`'s single decrement pass over
 * archived tasks and orphaned context rows, run once per ROOT-task completion. A `view` on the
 * context page would have to list rows that are not context to say the same thing.
 *
 * The cliff is a COHORT by construction: `archiveAllDone` stamps `archive_counter = 100` on every
 * done task in ONE statement and orphaning stamps `counter = 1000`, so a bulk operation lands its
 * whole cohort on a single completion — one measured receipt announced 163 rows at once, which is
 * the first and last time anybody heard about them. Every row here comes from the db layer
 * (`listCountingDownTasks`, `listCountingDownContexts`, and `listExpiringTasks` for the
 * already-at-zero "last-chance review" set); this page renders and writes NOTHING — rescuing is
 * `state`, removing is `delete` / `delete-context`.
 */
async function runExpiring(db: Surreal, state: StepState): Promise<number> {
  // "Within how many root completions of expiry" — a HORIZON, not a page size. The rows this page
  // lists are the ones close enough to expiry to be worth a decision; everything further out is
  // reported as a count. That keeps both reads on an indexed range (`archive_counter <= within`,
  // `counter <= within`) instead of sorting 1,148 archived tasks and 63 orphaned context rows to
  // show twenty of them.
  const within = typeof state.limit === 'number' && state.limit > 0 ? state.limit : 10;
  const [tasks, contexts, taskTotal, expiredTaskCount, contextTotals] = await Promise.all([
    listCountingDownTasks(db, within),
    listCountingDownContexts(db, within),
    countCountingDownTasks(db),
    // Which tasks are already OUT of countdown is the `listExpiringTasks` pool's answer, not a
    // `<= 0` this page re-derives — that pool is the spec's "last-chance review" set and it
    // decides its own membership. `countExpiringTasks` is that same membership test, counted.
    countExpiringTasks(db),
    countCountingDownContexts(db),
  ]);
  const expiredContexts = contextTotals.atZero;
  const total = taskTotal + contextTotals.total;

  console.log(
    stepLine({ page: 'expiring', ...(state.limit !== undefined ? { limit: within } : {}) }),
  );
  console.log('');
  if (total === 0) {
    console.log('Nothing is counting down — no archived task and no orphaned shared-context row.');
    return 0;
  }

  // ONE merged list, not two sections: both counters are measured in the same unit (root
  // completions), so "closest to expiry" is a single order across both tables — which is the one
  // question a reader opens this page with.
  const rows = [
    ...tasks.map(t => ({
      counter: t.archive_counter ?? 0,
      line: `  ${shortId(t.id)}  [archived|${t.archive_counter ?? 0}] ${orderText(t)}`,
    })),
    ...contexts.map(c => ({
      counter: c.counter ?? 0,
      line: `  ${shortId(c.id)}  [orphaned|${c.counter ?? 0}] "${clampNotice(c.text)}"`,
    })),
  ].sort((a, b) => a.counter - b.counter);

  console.log(
    `${taskTotal} archived task(s) and ${contextTotals.total} orphaned shared-context row(s) are ` +
      `counting down; the ${rows.length} within ${within} of expiry, closest first:`,
  );
  for (const row of rows) console.log(row.line);
  if (total > rows.length)
    console.log(
      `… ${total - rows.length} more are further out — raise "limit" (now ${within}) to widen ` +
        'the horizon.',
    );

  const atZero = expiredTaskCount + expiredContexts;
  if (atZero > 0)
    console.log(
      `\n${atZero} of them already reached zero: announced once on completion that ended ` +
        'their countdown, and waiting for deliberate delete ever since.',
    );
  console.log('');
  console.log('Nothing was deleted by reading this. One counter step = one ROOT-task completion.');
  console.log('  Keep one: {"page":"state","task":"<id above>","to":"open"} (clears its counter).');
  console.log(
    '  Remove one: {"page":"delete","task":"<id>"} · {"page":"delete-context","context":"<id>"}.',
  );
  return 0;
}

/** `archive-done` — convert every done task to archived. */
async function runArchiveDone(db: Surreal, state: StepState): Promise<number> {
  if (state.confirm !== true) {
    console.log(stepLine({ page: 'archive-done' }));
    console.log('');
    console.log('Step: archive-done — every [done] task becomes [archived]. Nothing changed yet.');
    console.log('Add "confirm":true and re-send to proceed.');
    console.log(resendLine({ page: 'archive-done', confirm: true }));
    return 0;
  }
  const archived = await archiveAllDone(db);
  console.log(`✓ archived ${archived.length} done task(s).`);
  return 0;
}

/** `interrupt` — set the active task aside (back to open) and start another. */
async function runInterrupt(db: Surreal, state: StepState): Promise<number> {
  const active = await activeTask(db);
  if (!active)
    return promptError(
      { page: 'interrupt' },
      'nothing is in-progress.',
      'Use {"page":"start"} to begin task first.',
      '{"help":"interrupt"} = pause current, start another.',
    );
  if (!state.task) {
    console.log(stepLine({ page: 'interrupt' }));
    console.log('');
    console.log(
      `Step: interrupt — pause ${shortId(active.id)} "${orderText(active)}" for urgent work.`,
    );
    console.log(
      'Add "task": "<short-id to switch to>" and re-send (capture it first if it is new).',
    );
    return 0;
  }
  const target = await findTaskByShortId(db, state.task.replace(/^task:/, ''));
  if (!target)
    return promptError(
      { page: 'interrupt' },
      `task "${state.task}" not found.`,
      'Check short id. Use {"page":"chain"} to browse.',
      '{"help":"interrupt"} = pause current, start another.',
    );
  const activeSid = shortId(active.id);
  const targetSid = shortId(target.id);
  // Refuse BEFORE pausing the active task — otherwise a parked target would leave the lane empty.
  if (hasOpenQuestion(target))
    return parkedRefusal({ page: 'interrupt', task: targetSid }, targetSid);
  // NO `precedenceRefusal` here, deliberately: `start` and `state` both refuse a target that
  // prioritized work outranks, and this page is the one escape hatch from that standing order.
  // Giving it the precedence ban too would "complete" the symmetry and leave interrupt unable to
  // preempt anything — a no-op page. Rank is exactly what urgency may override.
  //
  // Urgency is not an exemption from the REST: it does not finish the blocker the target waits on,
  // and it does not answer the question parked above it. A target `start` would refuse is a target no worker
  // can actually do, so switching to it would strand the lane on unworkable work AND leave the
  // paused task behind. Same helper as `start` and `state`, and BEFORE the pause for the same
  // reason the question refusal is.
  const unstartable = await claimRefusal(db, target, { page: 'interrupt', task: targetSid });
  if (unstartable !== null) return unstartable;
  await setTaskState(db, active.id, 'open');
  emitTaskNotification(
    activeSid,
    'stopped',
    `Agent paused on task "${orderText(active)}" for urgent work`,
  );
  await setTaskState(db, target.id, 'in_progress');
  stampClaim(target.id.toString());
  emitTaskNotification(targetSid, 'started', `Agent started on task "${orderText(target)}"`);
  console.log(
    clampVerdict(
      `✓ paused ${activeSid} "${orderText(active)}" → now working ${targetSid} "${orderText(target)}".`,
    ),
  );
  return 0;
}

/** `move` — reparent a task to a new parent. */
/** One line per bundled row kind, for the preview and the verdict. */
function bundleLines(bundle: MoveBundle): string[] {
  const lines = [
    ...bundle.tasks.map(t => `  task ${shortId(t.id)}  "${orderText(t)}"`),
    ...bundle.messages.map(m => `  msg:${shortId(m.id)}  "${clampNotice(m.text)}"`),
  ];
  const extras = [
    bundle.notes.length > 0 ? `${bundle.notes.length} note(s)` : '',
    bundle.attachments.length > 0 ? `${bundle.attachments.length} attachment(s)` : '',
    bundle.contexts.length > 0 ? `${bundle.contexts.length} context entr(y/ies), copied` : '',
  ].filter(Boolean);
  if (extras.length > 0) lines.push(`  plus ${extras.join(', ')}`);
  // A message shared with tasks that stay is split: a copy with the moved criteria goes along.
  for (const { original, copy, moved } of bundle.splits)
    lines.push(
      `  msg:${shortId(original.id)} split: copy msg:${shortId(copy.id)} takes AC ${moved.join(', ') || 'none'}; ` +
        'original stays here, those ACs marked transferred',
    );
  return lines;
}

/**
 * `move-folder` — move a task or a message into ANOTHER folder's tracker, taking everything linked
 * to it along in the same call (db/folder-move.ts owns what "linked" means and the write order).
 * Two-phase like `delete`: without `"confirm":true` it lists what would move and writes nothing.
 */
const memFolderStores = new Map<string, Promise<Surreal>>();

/** Another folder's store. On the mem engine each folder keeps one store for the process, so what
 *  was written there can be read back. */
export function folderStore(folder: string): Promise<Surreal> {
  if (process.env.GUIDE_ENGINE !== 'mem') return connectDb(folder);
  let store = memFolderStores.get(folder);
  if (!store) {
    store = createMemDb().then(m => m.db);
    memFolderStores.set(folder, store);
  }
  return store;
}

async function closeFolderStore(store: Surreal): Promise<void> {
  if (process.env.GUIDE_ENGINE !== 'mem') await store.close().catch(() => undefined);
}

async function runMoveFolder(db: Surreal, state: StepState): Promise<number> {
  const echo = {
    page: 'move-folder',
    task: state.task,
    message: state.message,
    folder: state.folder,
  };
  const help = '{"help":"move-folder"} = move work to another folder.';
  const example =
    'Example: {"page":"move-folder","task":"<short-id>","folder":"/abs/path/to/other/folder"}';
  if ((state.task === undefined) === (state.message === undefined))
    return promptError(
      echo,
      'name exactly one of "task" or "message".',
      'Send "task":"<short-id>" to move task, or "message":"<id>" to move message.',
      help,
      example,
    );
  if (!state.folder?.trim())
    return promptError(
      echo,
      'no "folder" given.',
      'Add "folder": other tracker folder.',
      help,
      example,
    );

  const here = stepProjectRoot();
  const folder = isAbsolute(state.folder) ? resolve(state.folder) : resolve(here, state.folder);
  if (folder === resolve(here))
    return promptError(echo, `"${folder}" is this folder already.`, 'Name different folder.', help);
  if (!hasGuideDir(folder))
    return promptError(
      echo,
      `"${folder}" holds no tracker (no .guide/ folder).`,
      'Pick folder that already has tracker — open it as board tab first to create one.',
      help,
    );

  const seed = seedFrom(state);
  const found = state.task
    ? await findTaskByShortId(db, state.task.replace(/^task:/, ''))
    : await findMessageByShortId(db, (state.message ?? '').replace(/^msg:/, ''));
  if (!seed || !found)
    return promptError(
      echo,
      `${state.task ? `task "${state.task}"` : `message "${state.message}"`} not found in this folder.`,
      'Check id. Use {"page":"chain"} to browse.',
      help,
    );

  const bundle = await collectMoveBundle(db, seed);
  // The target refuses a finding at root (`task_finding_never_root`): say so before writing.
  const rooted = rootedFindings(bundle);
  if (rooted.length > 0) {
    console.log(stepLine(echo));
    console.log('');
    console.log(
      `⚠ ${rooted.length} finding(s) in this move would land at root in ${folder}, where a finding never sits:`,
    );
    for (const t of rooted)
      console.log(
        `  ${shortId(t.id)}  "${orderText(t)}" — its parent ${shortId(t.parent!)} stays here`,
      );
    const parents = [...new Set(rooted.map(t => shortId(t.parent!)))].join(', ');
    console.log(
      `  Fix: move parent ${parents} instead (it takes the finding along), or {"page":"move"} the finding under another task first. Nothing moved.`,
    );
    return 1;
  }
  // The user's move takes a worked task off its run too: its row leaves this folder, so the lane
  // here stops the worker (`enforceClaim` reads it as gone), and the target's lanes pick the task
  // up in the state it had. An agent's move still refuses — the run is another agent's work.
  const held = heldTasks(bundle);
  if (held.length > 0 && state.fromUser !== true) {
    console.log(stepLine(echo));
    console.log('');
    console.log(
      `⚠ ${held.length} task(s) in this move are being worked right now, and worker keeps ` +
        'writing to this folder until its run ends:',
    );
    for (const t of held) console.log(`  ${shortId(t.id)} [${t.state}]  "${orderText(t)}"`);
    console.log('  Fix: wait for worker to finish, then move again. Nothing moved.');
    return 1;
  }
  // The user's move takes a message off the triage run reading it, as `inbox` edit/delete do; the
  // host stops that run. An agent's move still refuses — the run is another agent's work.
  const triaging = triagingMessages(bundle);
  if (triaging.length > 0 && state.fromUser !== true) {
    console.log(stepLine(echo));
    console.log('');
    console.log(`⚠ ${triaging.length} message(s) in this move are being triaged right now:`);
    for (const m of triaging) console.log(`  msg:${shortId(m.id)}  "${clampNotice(m.text)}"`);
    console.log('  Fix: wait for triage to finish, then move again. Nothing moved.');
    return 1;
  }

  if (state.confirm !== true) {
    console.log(stepLine(echo));
    console.log('');
    console.log(`Step: move-folder — these move to ${folder} together:`);
    for (const line of bundleLines(bundle)) console.log(line);
    if (triaging.length > 0)
      console.log(
        `${triaging.length} message(s) are taken off the triage run here; triage there reads them.`,
      );
    if (held.length > 0)
      console.log(
        `${held.length} task(s) are taken off the worker running them here; lanes there carry them on.`,
      );
    console.log('Ids stay same. Each moved row gets move time as its creation time.');
    console.log('Add "confirm":true and re-send to move. Nothing is moved yet.');
    console.log(resendLine({ ...echo, folder, confirm: true }));
    return 0;
  }

  // Held here first, so the run cannot file a task from it before the delete. The copy is written
  // from the snapshot read before the hold, and with no checkout (`rowsForTarget`), so it arrives
  // queued for the target's triage.
  for (const m of triaging) {
    if (!(await takeOverMessage(db, m.id)))
      return promptError(
        echo,
        `msg:${shortId(m.id)} was triaged meanwhile — nothing moved.`,
        'Send same move again: it now takes task triage filed along.',
        help,
      );
  }

  const target = await folderStore(folder);
  try {
    await writeBundle(target, bundle, folder);
  } catch (err) {
    return promptError(
      echo,
      `writing to ${folder} failed: ${(err as Error).message}. Nothing moved.`,
      'Fix cause, then move again.',
      help,
    );
  } finally {
    await closeFolderStore(target);
  }
  const report = await removeBundle(db, bundle, folder);
  console.log(
    clampVerdict(
      `✓ moved ${bundle.tasks.length} task(s) and ${bundle.messages.length} message(s) to ${folder}.`,
    ),
  );
  for (const line of bundleLines(bundle)) console.log(line);
  const unblocked = await getTasksByIds(db, report.unblocked);
  if (unblocked.length > 0) {
    console.log(`${unblocked.length} task(s) here no longer wait on anything:`);
    for (const t of unblocked) console.log(`  ${shortId(t.id)}  "${orderText(t)}"`);
  }
  return 0;
}

async function runMove(db: Surreal, state: StepState): Promise<number> {
  if (!state.task)
    return promptError(
      { page: 'move' },
      'no task specified.',
      'Add "task": "<short-id>" — move requires target.',
      '{"help":"move"} = reparent task.',
    );
  const task = await findTaskByShortId(db, state.task.replace(/^task:/, ''));
  if (!task)
    return promptError(
      { page: 'move' },
      `task "${state.task}" not found.`,
      'Check short id. Use {"page":"chain"} to browse.',
      '{"help":"move"} = reparent task.',
    );
  const sid = shortId(task.id);

  if (!state.parent && state.parent !== null) {
    // First call: ask for parent
    const currentParent = task.parent ? shortId(task.parent) : '(root)';
    console.log(stepLine({ page: 'move', task: sid }));
    console.log('');
    console.log(clampVerdict(`Step: move — reparent ${sid} "${orderText(task)}"`));
    console.log(`Current location: ${currentParent}`);
    console.log(
      'Add "parent": "<short-id of new parent>" (or "parent": null for root) and re-send.',
    );
    console.log(
      'Id that matches no task is refused — it is NOT read as root, so typo cannot orphan this task.',
    );
    return 0;
  }

  // `null` means root; an ABSENT parent re-prompts above, so the two never collapse into each
  // other. Resolved BEFORE the confirmation preview so a typo is refused where it is cheap,
  // rather than rendering a "→ root" prompt the caller would re-send verbatim.
  const newParentId = state.parent === null ? null : state.parent.replace(/^task:/, '');
  const newParent = newParentId === null ? null : await findTaskByShortId(db, newParentId);
  if (newParentId !== null && !newParent) {
    // Unresolvable used to fall through `newParentRecId || null` into moveTask(…, null): the task
    // landed at ROOT, its old parent unrecorded and unrecoverable, under a "✓ moved … → root"
    // success line. Hit for real on 2026-08-30. Refuse instead.
    const currentParent = task.parent ? shortId(task.parent) : 'root';
    return promptError(
      { page: 'move', task: sid },
      `parent "${newParentId}" not found — ${sid} was NOT moved (still under ${currentParent}).`,
      'Check short id ({"page":"chain"} browses tree), or send "parent": null to move to root.',
      '{"help":"move"} = reparent task.',
    );
  }
  if (!newParent && task.finding) {
    // USER RULING (msg mf3yopx5oky7o3yb0rif): a finding belongs to a user ticket at some depth.
    return promptError(
      { page: 'move', task: sid },
      `${sid} is a finding — a finding never sits at root. It was NOT moved.`,
      'Name the user ticket it belongs to as "parent".',
      '{"help":"move"} = reparent task.',
    );
  }
  const newParentDisplay = newParent
    ? `${shortId(newParent.id)} "${orderText(newParent)}"`
    : 'root';

  if (state.confirm !== true) {
    // Second call: show confirmation
    const children = await getChildren(db, task.id);

    console.log(stepLine({ page: 'move', task: sid, parent: state.parent ?? null }));
    console.log('');
    console.log(
      `Step: move — confirm reparenting ${sid} "${orderText(task)}" → ${newParentDisplay}`,
    );
    if (children.length > 0) {
      console.log(`Note: ${children.length} child task(s) will move along with this task.`);
    }
    console.log('Add "confirm":true and re-send to proceed. Nothing has moved yet.');
    console.log(
      resendLine({ page: 'move', task: sid, parent: state.parent ?? null, confirm: true }),
    );
    return 0;
  }

  // Execute the move
  try {
    await moveTask(db, task.id, newParent?.id ?? null);
    console.log(clampVerdict(`✓ moved ${sid} "${orderText(task)}" → ${newParentDisplay}.`));
  } catch (err) {
    if (err instanceof CycleError) {
      return promptError(
        { page: 'move', task: sid, parent: state.parent },
        'cannot move to descendant (would create cycle).',
        "Pick parent that is not in task's subtree.",
        '{"help":"move"} = reparent task.',
      );
    }
    throw err;
  }
  return 0;
}

/** `merge` — merge a duplicate/merged task with an existing task. */
async function runMerge(db: Surreal, state: StepState): Promise<number> {
  if (!state.task)
    return promptError(
      { page: 'merge' },
      'no task specified.',
      'Add "task": "<short-id of duplicate>" — merge requires duplicate task.',
      '{"help":"merge"} = merge duplicate tasks.',
    );
  const duplicate = await findTaskByShortId(db, state.task.replace(/^task:/, ''));
  if (!duplicate)
    return promptError(
      { page: 'merge' },
      `task "${state.task}" not found.`,
      'Check short id. Use {"page":"chain"} to browse.',
      '{"help":"merge"} = merge duplicate tasks.',
    );
  const dupSid = shortId(duplicate.id);

  if (!state.to) {
    // First call: ask for target task
    console.log(stepLine({ page: 'merge', task: dupSid }));
    console.log('');
    console.log(
      `Step: merge — consolidate ${dupSid} "${orderText(duplicate)}" into existing task.`,
    );
    console.log('Add "to": "<short-id of original task>" and re-send.');
    return 0;
  }

  const target = await findTaskByShortId(db, state.to.replace(/^task:/, ''));
  if (!target)
    return promptError(
      { page: 'merge', task: dupSid },
      `target task "${state.to}" not found.`,
      'Check short id. Use {"page":"chain"} to browse.',
      '{"help":"merge"} = merge duplicate tasks.',
    );
  const targetSid = shortId(target.id);

  // Settling a nomination as SEPARATE work — the non-destructive half of the merge decision, and
  // the reason a worker never has to hand this back to the user. Answered before the confirm gate
  // because there is nothing to confirm: no row is folded, no row is deleted, the reader's ruling
  // is simply recorded so the pair stops being nominated (db/tasks.ts `settleMergeCandidate`).
  if (state.separate === true) {
    const why = (state.why ?? '').trim();
    if (!why)
      return promptError(
        { page: 'merge', separate: true, task: dupSid, to: targetSid },
        'no reason given for keeping them separate.',
        `Add "why": "<what makes ${dupSid} and ${targetSid} different jobs>" — next reader of ${dupSid} gets your words, and that is what stops pair being flagged again.`,
        '{"help":"merge"} = merge duplicate tasks, or record two as separate work.',
      );
    const settled = await settleMergeCandidate(db, duplicate.id, targetSid, why);
    if (!settled)
      return promptError(
        { page: 'merge', separate: true, task: dupSid, to: targetSid },
        `${dupSid} has no open merge nomination for ${targetSid}.`,
        `Nothing to settle — either it was settled already, or pair was never flagged. Check ${dupSid}'s MERGE CHECK block: {"page":"work","task":"${dupSid}"}.`,
        '{"help":"merge"} = merge duplicate tasks, or record two as separate work.',
      );
    console.log(
      `✓ recorded: ${dupSid} and ${targetSid} are SEPARATE work — "${why}". Nothing was merged.`,
    );
    console.log(`  ${dupSid} keeps its own work; pair will not be flagged again.`);
    return 0;
  }

  if (state.confirm !== true) {
    // Second call: show confirmation
    const dupChildren = await getChildren(db, duplicate.id);
    const targetChildren = await getChildren(db, target.id);

    console.log(stepLine({ page: 'merge', task: dupSid, to: targetSid }));
    console.log('');
    console.log(`Step: merge — consolidate ${dupSid} into ${targetSid}`);
    console.log(
      `Duplicate has ${dupChildren.length} child(ren), target has ${targetChildren.length} child(ren).`,
    );
    console.log(
      "Action: fold duplicate INTO target — target keeps its id and gains duplicate's " +
        'messages, ACs, files and reference edges, its title/summary/verify/why appended to ' +
        'dx_notes, and its children reparented; notes and message task_context are repointed. ' +
        'Target is reopened if closed. Duplicate record itself is then deleted.',
    );
    // The duplicate's EMBEDDED questions travel with it (db/tasks.ts mergeTasks) — named here,
    // before any write, because an unanswered one is a USER decision and carrying it changes which
    // task the user will be asked about. An operator who disagrees moves it first, so the exact
    // `move_to` command is printed per question rather than described.
    const dupQuestions = duplicate.questions ?? [];
    const dupOpen = dupQuestions.filter(isUnresolved);
    if (dupQuestions.length > 0) {
      console.log(
        `Questions: ${dupQuestions.length} on duplicate (${dupOpen.length} unanswered) are ` +
          `CARRIED onto ${targetSid}; unanswered one parks ${targetSid} until it is answered.`,
      );
      for (const q of dupOpen) {
        console.log(`  [?] ${q.id}: ${q.ask}`);
        console.log(
          `      about DIFFERENT task? move it first: {"page":"question","task":"${dupSid}","question":"${q.id}","move_to":"<the task it is really about>"}`,
        );
      }
    }
    console.log('Add "confirm":true and re-send to proceed. Nothing is merged yet.');
    console.log(resendLine({ page: 'merge', task: dupSid, to: targetSid, confirm: true }));
    return 0;
  }

  // Execute the merge. This page used to do its own cheap approximation — reparent the children,
  // then `deleteTaskDeep` the duplicate — which silently threw away the duplicate's messages,
  // ACs, dx_notes, verify/why and every reference edge, and left `claude_note.task` blanked and
  // `message.task_context` dangling at a deleted record. `mergeTasks` is the careful fold that
  // the OTHER merge route (answering a merge-candidate question, db/tasks.ts answerTask) has
  // always used; both routes go through it now, so which one a duplicate travelled no longer
  // decides whether its history survives.
  try {
    const dupChildren = await getChildren(db, duplicate.id);
    // Read off the duplicate BEFORE the fold deletes it — the receipt below is the only place a
    // carried decision is announced at the moment it changes hands.
    const carriedOpen = (duplicate.questions ?? []).filter(isUnresolved);
    await mergeTasks(db, target.id, duplicate.id);
    // Reopen AFTER the fold, not before: `mergeTasks` reopens the keeper AND its ancestors, but
    // only for its own done-keeper/open-fold case. Reopening first would hide that case from it
    // (the keeper would already read `open`), and its rule does not cover an ARCHIVED target or a
    // closed duplicate at all — which the page has always reopened. Running last keeps both: the
    // ancestor walk still fires, and this is an idempotent no-op when it already did.
    const wasClosed = target.state === 'done' || target.state === 'archived';
    if (wasClosed) {
      await updateTaskFields(db, target.id, { state: 'open' });
    }

    console.log(`✓ merged ${dupSid} into ${targetSid}.`);
    if (wasClosed) {
      console.log(`  Reopened ${targetSid} (was closed).`);
    }
    if (dupChildren.length > 0) {
      console.log(`  Reparented ${dupChildren.length} child(ren) to ${targetSid}.`);
    }
    if (carriedOpen.length > 0) {
      console.log(
        `  Carried ${carriedOpen.length} unanswered question(s) onto ${targetSid} ` +
          `(${carriedOpen.map(q => q.id).join(', ')}) — ${targetSid} is parked until answered.`,
      );
      console.log(
        `  Wrong task for one of them? {"page":"question","task":"${targetSid}","question":"<id above>","move_to":"<the task it is really about>"}.`,
      );
    }
  } catch (err) {
    // `mergeTasks` refuses the ancestor case with its own MergeCycleError BEFORE any write; the
    // old body reached the same refusal only indirectly, via moveTask's CycleError. Both are
    // caught, or the swap would turn a handled refusal into an uncaught throw.
    if (err instanceof CycleError || err instanceof MergeCycleError) {
      return promptError(
        { page: 'merge', task: dupSid, to: targetSid },
        'cannot merge (would create cycle).',
        "Ensure target is not in duplicate's subtree.",
        '{"help":"merge"} = merge duplicate tasks.',
      );
    }
    throw err;
  }
  return 0;
}

/** Longest identifying text an `order` row prints — enough to tell two filings apart, short
 * enough that the whole ranked listing reads in one screen. */
const ORDER_TEXT_LEN = 100;

/**
 * The single line of text an `order` row carries. In this tracker a `title` is not a title — it is
 * the whole FILING, routinely thousands of characters of multi-paragraph evidence — so the ranked
 * listing renders the one-line `summary` every task already stores, falls back to the title only
 * when a row has none, and clamps either to one short line. A ranked listing has to IDENTIFY a
 * row; reprinting its body is what made this the most expensive page in the CLI.
 */
function orderText(t: { summary?: string; title: string }): string {
  const source = (t.summary ?? '').trim() || t.title;
  const line = source.split('\n')[0].trim();
  return line.length > ORDER_TEXT_LEN ? `${line.slice(0, ORDER_TEXT_LEN - 1)}…` : line;
}

/**
 * Why the router will not serve a row this listing shows — the one fact a rank-ordered listing
 * cannot carry, and the reason a correctly-placed mark could still never dispatch.
 *
 * `listPrioritized` ranks rows FLAT; selection is a WALK (`nextLeaf`), and the walk knows two
 * things the row does not. UPWARD: a blocked or question-parked ANCESTOR prunes its whole subtree
 * (`prunesSubtree`), so a row with no blocker and no question of its own is still out of
 * selection. DOWNWARD: children are served before self, so a row with an open subtask is not the
 * leaf its own rank promises. Measured on psgp1jnbkb7rplbue1fo (2026-08-31), which had BOTH and
 * showed neither: it listed `[open]` at the strongest rank while the same page answered
 * `Next up:` with a row four ranks behind it, and three sessions in a row read that as "outranked"
 * and re-ranked it — the one repair that could never work.
 *
 * The wording deliberately matches `claimRefusal`'s, since a reader who acts on this line lands
 * there next. Returns null for a row selection really can serve.
 */
function orderSkipReason(
  task: TaskRecord,
  view: ScopedSelectionView,
  states: Map<string, EffectiveTaskState>,
): null | string {
  const key = task.id.toString();
  // The rows the view was derived over — the row's own chain and the blockers it points at, which
  // is everything this function has to NAME. It used to take the whole table for the same job.
  const byId = view.byId;
  /** The edges that still wait, named. Completion keeps an edge onto finished work, and that
   * edge holds nothing until its blocker is reopened, so it is not a current wait. */
  const waitOn = (holder: TaskRecord): string =>
    openBlockers(holder, byId)
      .map(ref => shortId(ref))
      .join(', ');

  if (view.unreachable.has(key)) {
    const culprit = byId.get(view.prunedBy.get(key) ?? '');
    const asid = culprit ? shortId(culprit.id) : '<ancestor>';
    const parkedAbove = culprit ? hasOpenQuestion(culprit) : false;
    return parkedAbove
      ? `skipped: under ${asid}, parked on unanswered question — that whole subtree is out of selection`
      : `skipped: under ${asid}, waiting on ${culprit ? waitOn(culprit) : 'unfinished work'} — that whole subtree is out of selection`;
  }
  if (isBlocked(task, byId)) return `skipped: waiting on ${waitOn(task)}`;
  const effective = states.get(key);
  if (effective === 'questions') return 'skipped: parked on unanswered question';
  if (effective === 'blocked') return 'skipped: its own open subtask(s) are served first';
  if (effective === 'in_progress') return null;
  // Everything past this point is the CATCH-ALL, and it is the point of it: the four causes above
  // are an ENUM, and a cause outside it rendered as no suffix at all — a row silently reached past
  // with nothing on the line to say so (measured read-only 2026-09-01 on the `order` page, filed
  // under 87nubhch0hjs505pvbiz). The shape of the fix is that an unrecognised cause can no longer
  // render as silence.
  //
  // The other reproducible instance used to be reported here — a row whose ancestor is archived or
  // no longer resolves, which the walk dropped from every root. It is no longer a skip: the walk
  // ADOPTS such an orphan as a root (`groupByParent`, db/tasks.ts), so the row is servable and this
  // page must not claim otherwise (oly9s1t6x52wl16mcgpb). The `walkReach` helper that derived it
  // went with it.
  //
  // `dfsLeaf` only ever returns a row whose own state is `open`, so any other effective state is
  // a row selection will not hand out however it is ranked.
  if (effective !== undefined && effective !== 'open')
    return `skipped: [${effective}] — selection only ever hands out open row`;
  return null;
}

/**
 * `order` — the standing priority order, read-only. Every OTHER way to see the queue is a side
 * effect of mutating it (`prioritize` prints it only after placing/lifting a mark); this is the
 * one page that answers "what is the order?" without touching anything. It reads `listPrioritized`,
 * `countUnprioritizedOpen`, `nextLeaf` and `explainPick` — SELECTs only, no UPDATE anywhere on
 * this path — so a task-lane worker mid-task can check another task's standing without risking
 * its own in-progress state.
 */
/**
 * The ranked listing itself — one short line per SERVABLE row, the terminal rows as a count, and
 * the blind spot the listing cannot show — returned as LINES, so the two pages that print a
 * priority queue print ONE rendering of it.
 *
 * `order` and `prioritize` each carried their own copy, and they drifted the moment one of them
 * was fixed: `order` learned to render a row's one-line `summary` and to drop terminal rows, while
 * `prioritize` — the page a triage worker actually calls, twice if it places two tasks — went on
 * reprinting whole multi-paragraph filings back at it as a receipt (fxsp0w7y6m7ur31vwnjm; the live
 * `order` page had already gone 64,320 -> 3,320 bytes). `cursor` is prioritize's one genuine
 * addition, the `→` on the row just placed, and the only reason a second renderer ever existed.
 *
 * Terminal rows leave the RENDERED listing, not the query: `listPrioritized`, `nextLeaf` and
 * `explainPick` still see exactly the rows they always did, so nothing either page computes
 * changes — it only stops printing work nobody can ever be handed. A done/archived row is not a
 * placement anchor either: `prioritize` takes `before`/`after` a task you intend to run RELATIVE
 * to, and nobody ranks new work behind something already finished.
 */
async function orderListing(
  db: Surreal,
  queue: TaskRecord[],
  cursor?: RecordId<'task'>,
): Promise<string[]> {
  const lines: string[] = [];
  const servable = queue.filter(t => t.state !== 'done' && t.state !== 'archived');
  // The rows this listing PRINTS, not the table. Both derivations need links the row itself does
  // not carry — the ancestor that explains a skip, the subtasks that gate it — and both now take
  // them from the database (`selectionViewFor`, `effectiveStatesFor`) instead of from a full
  // `SELECT * FROM task` handed to the JS pass. SELECT only: rendering the listing writes nothing.
  const view = await selectionViewFor(db, servable);
  const states = await effectiveStatesFor(db, servable);
  const terminal = queue.length - servable.length;
  if (servable.length === 0) {
    lines.push(
      queue.length === 0
        ? 'No task carries priority mark — router walks plain sort_order.'
        : `No SERVABLE task carries priority mark — all ${terminal} marked task(s) are done/archived. Router walks plain sort_order.`,
    );
  } else {
    lines.push('Priority order (served top-down, each subtree finished before next):');
    servable.forEach((t, i) => {
      const why = orderSkipReason(t, view, states);
      // The EFFECTIVE state, never the raw `state` column. `blocked` is derived and never stored
      // (`setTaskState` cannot even write it), so interpolating `t.state` here made this page
      // answer `[open]` for a row `search` — which renders the derived value through `taskRow` —
      // called `[blocked]`: two pages disagreeing about one row, with nothing to say which was
      // authoritative (87nubhch0hjs505pvbiz, measured live on psgp1jnbkb7rplbue1fo).
      const shown = states.get(t.id.toString()) ?? effectiveState(t);
      // The cursor column exists only when a caller names a row, so the read-only listing keeps
      // the exact shape it had.
      const mark =
        cursor === undefined ? '' : `${t.id.toString() === cursor.toString() ? '→' : ' '} `;
      lines.push(
        `  ${mark}${i + 1}. rank ${t.priority ?? 0}${
          t.priority_why === undefined ? '' : ` (why: ${t.priority_why})`
        }  ${shortId(t.id)}  [${shown}] ${orderText(t)}${why ? ` — ${why}` : ''}`,
      );
    });
    if (terminal > 0) {
      lines.push(
        `  (+${terminal} marked task(s) already done/archived — terminal, never servable, not listed.)`,
      );
    }
  }
  // The listing's own blind spot, STATED rather than left to be inferred. `listPrioritized` selects
  // marked tasks only, so every unmarked open task is missing above; read as if it were the whole
  // queue, a listing of finished marks says "nothing here outranks my task", which is backwards —
  // and a short listing against a much larger pool has already been misread as data loss.
  const unmarked = await countUnprioritizedOpen(db);
  lines.push(
    `Marked tasks only — ${unmarked} open task(s) carry no mark and are NOT listed here; they are served after every row above, in plain sort_order.`,
  );
  if (unmarked > 0) {
    lines.push(
      '  Find them with {"page":"search","query":"<words>"} or {"page":"session-status"}; give one place here with {"page":"prioritize","task":"<id>","after":"<id>"}.',
    );
  }
  return lines;
}

async function runOrder(db: Surreal, _state: StepState): Promise<number> {
  console.log(stepLine({ page: 'order' }));
  console.log('');
  const queue = await listPrioritized(db);
  for (const line of await orderListing(db, queue)) console.log(line);
  const next = await nextLeaf(db);
  if (next) {
    console.log(`Next up: ${shortId(next.id)} "${orderText(next)}"`);
    const why = await explainPick(db, next.id);
    if (why) console.log(explainPickLine(why));
  }
  console.log('Read-only — this page never writes. Change order with {"page":"prioritize", ...}.');
  return 0;
}

/**
 * `prioritize` — mark a task as taking precedence over unprioritized work, place it RELATIVE to
 * another task (`"before"` / `"after"` / `"first"`), or lift the mark (`"clear": true`). The mark
 * lives on the task record (the protocol is stateless), and selection derives it down the tree:
 * every open descendant of a prioritized task is served before unrelated work, so splitting or
 * extending the priority can't lose the lane.
 *
 * The relative forms are the ones an agent should reach for — it names a NEIGHBOUR, never a
 * number, and the fractional rank between that neighbour and the next is computed for it. Nothing
 * else in the queue is renumbered, so "put this in front of that" is a one-row write that cannot
 * disturb an order it was not asked about.
 */
async function runPrioritize(db: Surreal, state: StepState): Promise<number> {
  if (!state.task)
    return promptError(
      { page: 'prioritize' },
      'no task specified.',
      'Add "task": "<short-id>" — prioritize never guesses target.',
      '{"help":"prioritize"} = rank task above other work.',
    );
  const task = await findTaskByShortId(db, state.task.replace(/^task:/, ''));
  if (!task)
    return promptError(
      { page: 'prioritize' },
      `task "${state.task}" not found.`,
      'Check short id. Use {"page":"chain"} to browse tasks.',
      '{"help":"prioritize"} = rank task above other work.',
    );
  const sid = shortId(task.id);
  // Filled by the placement branch, which reads the order back to render where the mark landed;
  // reused for the listing below so one page never prints two different reads of one queue.
  let marked: TaskRecord[] | undefined;

  if (state.clear === true) {
    if (task.priority === undefined) {
      console.log(stepLine({ page: 'prioritize', task: sid, clear: true }));
      console.log(`✓ ${sid} "${orderText(task)}" carries no priority — nothing to lift.`);
      return 0;
    }
    await clearPriority(db, task.id);
    console.log(stepLine({ page: 'prioritize', task: sid, clear: true }));
    console.log(`✓ lifted priority from ${sid} "${orderText(task)}" — it rejoins normal order.`);
  } else {
    if (state.before !== undefined && state.after !== undefined)
      return promptError(
        { page: 'prioritize' },
        'both "before" and "after" given — task has one place in order.',
        'Send one of "before" / "after" / "first".',
        '{"help":"prioritize"} = rank task above other work.',
      );
    const placement: PriorityPlacement = {};
    // The anchor AS IT STOOD BEFORE the write — an unmarked one is given a mark of its own by
    // `prioritizeTask`, and that is a second row changing, so the page has to say it out loud.
    let anchor: TaskRecord | undefined;
    for (const [field, value] of [
      ['before', state.before],
      ['after', state.after],
    ] as const) {
      if (value === undefined) continue;
      const neighbour = await findTaskByShortId(db, value.replace(/^task:/, ''));
      if (!neighbour)
        return promptError(
          { page: 'prioritize' },
          `"${field}" task "${value}" not found.`,
          'Check short id. Use {"page":"chain"} to browse tasks.',
          '{"help":"prioritize"} = rank task above other work.',
        );
      placement[field] = neighbour.id;
      anchor = neighbour;
    }
    if (state.first === true) placement.first = true;

    let placed: TaskRecord;
    try {
      placed = await prioritizeTask(db, task.id, placement, state.why);
    } catch (err) {
      if (err instanceof PriorityPlacementError)
        return promptError(
          { page: 'prioritize' },
          err.message,
          'Name different neighbour, or send "first": true to go to front.',
          '{"help":"prioritize"} = rank task above other work.',
        );
      throw err;
    }
    const where =
      state.first === true
        ? ' — ahead of every other priority'
        : state.before !== undefined
          ? ` — ahead of ${state.before}`
          : state.after !== undefined
            ? ` — behind ${state.after}`
            : '';
    // Read back BEFORE the receipt is printed: every line below reports the order that was
    // actually written, not the one the call asked for. `after` spent months reporting success on
    // an inverted placement precisely because nothing here re-read the queue.
    marked = await listPrioritized(db);
    console.log(
      stepLine({
        page: 'prioritize',
        task: sid,
        ...(state.first === true ? { first: true } : {}),
        ...(state.before !== undefined ? { before: state.before } : {}),
        ...(state.after !== undefined ? { after: state.after } : {}),
      }),
    );
    if (placed.priority === undefined)
      console.log(
        `✓ placed ${sid} "${orderText(task)}"${where} in plain order, unmarked — ${shortId(anchor!.id)} is an unmarked sibling, and a mark would serve ${sid} ahead of every unmarked sibling.`,
      );
    else
      console.log(
        `✓ prioritized ${sid} "${orderText(task)}" at rank ${placed.priority}${where}; it and its subtree come before other work.`,
      );
    if (anchor !== undefined && anchor.priority === undefined && placed.priority !== undefined) {
      const anchorRank = marked.find(t => t.id.toString() === anchor?.id.toString())?.priority;
      console.log(
        `  ${shortId(anchor.id)} "${orderText(anchor)}" carried no mark, so it was given one too ` +
          `(rank ${anchorRank ?? 0}) — nothing can sit behind unmarked task, and pair is ` +
          'now adjacent at bottom of order.',
      );
    }
    if (placed.priority !== undefined) console.log(`  ${landedLine(marked, task.id)}`);
    // Where it landed, then why it belongs there. Without this the field would be accepted
    // silently, which is indistinguishable from being dropped — the failure this page had before.
    if (placed.priority_why !== undefined)
      console.log(
        `  Reason recorded: ${placed.priority_why} — it prints next to rank on {"page":"order"}.`,
      );
  }

  const queue = marked ?? (await listPrioritized(db));
  // The SAME listing `order` prints, through the same helper — this page had its own copy, and the
  // copy is what let the row render drift (it still printed whole filings after `order` stopped).
  // `task.id` is the cursor: the one thing this listing shows that the read-only one does not.
  for (const line of await orderListing(db, queue, task.id)) console.log(line);
  const next = await nextLeaf(db);
  if (next) {
    console.log(`Next up: ${shortId(next.id)} "${orderText(next)}"`);
    const why = await explainPick(db, next.id);
    if (why) console.log(explainPickLine(why));
  }
  console.log(
    'Insert one relative to another instead of appending: {"page":"prioritize","task":"<id>","before":"<other>"}',
  );
  console.log(
    'Say why, so next reader can tell argued placement from accident: {"page":"prioritize","task":"<id>","after":"<other>","why":"<reason>"}',
  );
  console.log(
    'Lift it when it no longer outranks anything: {"page":"prioritize","task":"<id>","clear":true}',
  );
  return 0;
}

/**
 * Which two marks the new rank ACTUALLY landed between, read back from the written order.
 *
 * The success receipt names the neighbour the caller ASKED for, which is exactly what made an
 * inverted `after` invisible: the page reported "behind Y" while the row sat ahead of Y. This line
 * reports the outcome instead, so a placement that did not do what it was told is visible in the
 * output of the call that did it.
 */
function landedLine(queue: TaskRecord[], id: RecordId<'task'>): string {
  const at = queue.findIndex(t => t.id.toString() === id.toString());
  const label = (t: TaskRecord): string => `${shortId(t.id)} (rank ${t.priority ?? 0})`;
  const previous = at === -1 ? undefined : queue[at - 1];
  const next = at === -1 ? undefined : queue[at + 1];
  if (previous && next) return `Landed between ${label(previous)} and ${label(next)}.`;
  if (previous) return `Landed behind ${label(previous)} — back of order.`;
  if (next) return `Landed ahead of ${label(next)} — front of order.`;
  return 'Landed as the only mark in order.';
}

/**
 * One line answering "why did the router pick THIS?" — the pick's effective rank and where the
 * mark that produced it lives, what it is being served ahead of, and what the router passed over
 * and why. Rendered wherever a pick is announced, so the order is never a black box.
 */
export function explainPickLine(why: PickExplanation): string {
  const parts: string[] = [];
  if (why.rank === undefined) parts.push('no priority mark applies — plain order');
  else {
    const origin =
      why.source === 'own'
        ? 'marked on it'
        : why.markedBy
          ? `${why.source === 'ancestor' ? 'inherited from' : 'carried up from'} ${shortId(why.markedBy.id)}`
          : why.source;
    parts.push(`rank ${why.rank} (${origin})`);
    parts.push(`ahead of ${why.aheadOf} other open task(s)`);
  }
  parts.push(`${why.waiting} open task(s) waiting on unfinished work`);
  parts.push(`${why.parked} parked on question`);
  return `Why this one: ${parts.join('; ')}.`;
}

/**
 * The READ half of `depends`: what one task is waiting on, transitively, and nothing else. Prints
 * the same chain the write path prints after a change, so the two can never describe one row
 * differently — and says `waits on nothing` in words when there is no edge, which is the answer
 * that previously took a mutation to obtain.
 *
 * The ancestor line matters as much as the chain: `prunesSubtree` takes a whole subtree out of
 * selection, so a row holding no edge of its own can still be unservable because something ABOVE
 * it waits or is parked. A read that only showed the row's own edges would answer "waits on
 * nothing" to a task nobody can start, which is how the original defect stayed invisible.
 */
async function showDependencies(db: Surreal, task: TaskRecord): Promise<number> {
  const sid = shortId(task.id);
  console.log(stepLine({ page: 'depends', task: sid }));
  console.log('');
  const chain = await dependencyChain(db, task.id);
  // The task and the chain it waits on — the rows this page PRINTS. The upward half below comes
  // from `selectionViewFor`, which reads this task's ancestor chain rather than the table.
  const states = await effectiveStatesFor(db, [task, ...chain]);
  // `orderText`, not the title: a filing's title is the whole multi-paragraph body, and this page
  // is asked "what does it wait on?", not "what is it?".
  console.log(
    `${sid}  [${states.get(task.id.toString()) ?? effectiveState(task)}] ${orderText(task)}`,
  );
  if (chain.length === 0) {
    console.log(`${sid} waits on nothing — it holds no dependency edge.`);
  } else {
    console.log(`Waiting on (transitive, ${chain.length}):`);
    for (const dep of chain)
      console.log(
        `  ${shortId(dep.id)}  [${states.get(dep.id.toString()) ?? effectiveState(dep)}] ${orderText(dep)}`,
      );
  }
  const view = await selectionViewFor(db, [task]);
  const culprit = view.unreachable.has(task.id.toString())
    ? view.byId.get(view.prunedBy.get(task.id.toString()) ?? '')
    : undefined;
  if (culprit) {
    console.log(
      `Also held from ABOVE: ${shortId(culprit.id)} "${orderText(culprit)}" ${
        hasOpenQuestion(culprit)
          ? 'is parked on unanswered question'
          : 'is waiting on unfinished work'
      } — that prunes this whole subtree out of selection.`,
    );
  }
  console.log(
    'Read-only: nothing was written. Declare wait with ' +
      `{"page":"depends","task":"${sid}","on":["<blocker-id>"]}, lift every wait with "clear": true.`,
  );
  return 0;
}

/**
 * `depends` — declare that a task cannot start until other tasks land ("this cannot start until
 * that lands"), or lift that (`"clear": true`). With only a task and nothing else it READS the
 * current chain instead (`showDependencies`) and writes nothing. Stored as `blocked_by` edges, which selection
 * already prunes: a waiting task and its whole subtree stay out of the router until every task it
 * names is done. A blocker that is ALREADY done/archived is written too and flagged in the
 * receipt — blockedness is derived from the blocker's state, so that edge prunes nothing until the
 * blocker is reopened. The wait is TRANSITIVE — the page renders the full chain back so the agent
 * can see what it is actually waiting on rather than just its immediate neighbour.
 */
async function runDepends(db: Surreal, state: StepState): Promise<number> {
  const help = '{"help":"depends"} = declare what task waits on.';
  if (!state.task)
    return promptError(
      { page: 'depends' },
      'no task specified.',
      'Send: {"page":"depends","task":"<short-id>","on":["<blocker-id>"]}',
      help,
    );
  const task = await findTaskByShortId(db, state.task.replace(/^task:/, ''));
  if (!task)
    return promptError(
      { page: 'depends' },
      `task "${state.task}" not found.`,
      'Check short id. Use {"page":"chain"} to browse tasks.',
      help,
    );
  const sid = shortId(task.id);

  const named = state.on === undefined ? [] : Array.isArray(state.on) ? state.on : [state.on];
  // A bare `{"page":"depends","task":<id>}` is a READ, not a malformed write. It used to be
  // refused with `no dependency named`, which left the WRITE `{"clear": true}` as the only way to
  // ask what a row waits on — a write used as a read probe. Measured on psgp1jnbkb7rplbue1fo
  // (2026-08-31, 87nubhch0hjs505pvbiz): it rendered `[blocked]` on one page and `[open]` on
  // another, and settling which was true meant sending a mutation and reading its reply
  // ("waits on nothing — nothing to lift"). Requiring a write to perform a read was the trap.
  if (named.length === 0 && state.clear !== true) return await showDependencies(db, task);

  const resolved: TaskRecord[] = [];
  for (const raw of named) {
    const blocker = await findTaskByShortId(db, raw.replace(/^task:/, ''));
    if (!blocker)
      return promptError(
        { page: 'depends' },
        `dependency "${raw}" not found.`,
        'Check short id. Use {"page":"chain"} to browse tasks.',
        help,
      );
    if (blocker.id.toString() === task.id.toString())
      return promptError(
        { page: 'depends' },
        `${sid} cannot wait on itself.`,
        'Name different task.',
        help,
      );
    if (state.clear !== true) {
      const ancestor = await blockedByAncestor(db, task.id, blocker.id);
      if (ancestor) {
        const isParent = task.parent?.toString() === blocker.id.toString();
        return promptError(
          { page: 'depends' },
          `${shortId(blocker.id)} is ${sid}'s own ${
            isParent ? 'parent' : 'ancestor'
          } — child may never wait on its parent.`,
          `Children are served BEFORE their parent, so parent child waits on can never run and whole subtree stalls. If ${sid} needs specific part of ${shortId(
            ancestor.id,
          )} done first, carve that part OUT as sibling child of it ({"page":"split","task":"${shortId(
            ancestor.id,
          )}",...}), then wait on THAT child instead.`,
          help,
        );
      }
      // USER note dxc67c4f: a parent is never served while a subtask is unfinished, so a wait on
      // one says nothing the tree does not already say.
      if (await blockedByAncestor(db, blocker.id, task.id))
        return promptError(
          { page: 'depends' },
          `${shortId(blocker.id)} is a subtask of ${sid} — ${sid} already waits for every subtask.`,
          `${sid} is not served until each of its subtasks is done. Nothing to declare: end your run, it comes back after them.`,
          help,
        );
    }
    if (state.clear !== true && (await wouldCreateBlockCycle(db, task.id, blocker.id)))
      return promptError(
        { page: 'depends' },
        `${shortId(blocker.id)} already waits on ${sid} — that would be cycle, and neither could ever start.`,
        `Lift other edge first: {"page":"depends","task":"${shortId(blocker.id)}","on":["${sid}"],"clear":true}`,
        help,
      );
    resolved.push(blocker);
  }

  if (state.clear === true) {
    // Echoed on the WRITE branches too, not just the READ one (`showDependencies`): without it
    // this page ran, succeeded, and still looked like it had never run to anything that finds a
    // page's output by its STEP line.
    console.log(stepLine({ page: 'depends', task: sid, clear: true }));
    console.log('');
    const toRemove = resolved.length > 0 ? resolved.map(t => t.id) : (task.blocked_by ?? []);
    if (toRemove.length === 0) {
      console.log(`✓ ${sid} "${orderText(task)}" waits on nothing — nothing to lift.`);
      return 0;
    }
    await removeBlockers(db, task.id, toRemove);
    console.log(`✓ ${sid} "${orderText(task)}" no longer waits on ${toRemove.length} task(s).`);
  } else {
    // `isBlocked` reads each blocker's STATE (0folhc0mofi18k1j3vcf), so an edge onto a
    // `done`/`archived` row prunes nothing today — but it starts to hold the moment that row is
    // reopened. It used to be refused; the user ruled it written (msg:fzzesfztfh16wt54fnwk): a
    // task may assign blockers it expects to reopen, and an inert edge hurts nobody. The receipt
    // names the finished half so the agent knows those waits hold nothing right now.
    const finished = resolved.filter(blockerFinished);
    const pending = resolved.filter(t => !blockerFinished(t));
    console.log(stepLine({ page: 'depends', task: sid, on: resolved.map(t => shortId(t.id)) }));
    console.log('');
    await addBlockers(
      db,
      task.id,
      resolved.map(t => t.id),
    );
    if (pending.length > 0)
      console.log(
        `✓ ${sid} "${orderText(task)}" waits on ${pending.map(t => shortId(t.id)).join(', ')} — it and its subtree stay out of router until those are done.`,
      );
    if (finished.length > 0)
      console.log(
        `⚠ ${sid} "${orderText(task)}" waits on ${finished.map(t => `${shortId(t.id)} [${t.state}]`).join(', ')} — already finished, so that wait holds nothing until it is reopened; edge written.`,
      );
  }

  const chain = await dependencyChain(db, task.id);
  // Same derivation the READ path (`showDependencies`) already renders — this echo is the surface
  // an agent reads to answer "is it still blocked", and `[open]` on a blocked blocker was the
  // answer that was no evidence at all.
  const states = await effectiveStatesFor(db, chain);
  if (chain.length > 0) {
    console.log(`Waiting on (transitive, ${chain.length}):`);
    for (const dep of chain) console.log(taskRowFrom(dep, states));
  } else {
    console.log(`${sid} waits on nothing — it is back in router's pool.`);
  }
  const next = await nextLeaf(db);
  if (next) {
    console.log(`Next up: ${shortId(next.id)} "${orderText(next)}"`);
    const why = await explainPick(db, next.id);
    if (why) console.log(explainPickLine(why));
  }
  return 0;
}

/** `reorder` — change sort_order of a task within its siblings. */
async function runReorder(db: Surreal, state: StepState): Promise<number> {
  if (!state.task)
    return promptError(
      { page: 'reorder' },
      'no task specified.',
      'Add "task": "<short-id>" — reorder requires target.',
      '{"help":"reorder"} = change sort order.',
    );
  const task = await findTaskByShortId(db, state.task.replace(/^task:/, ''));
  if (!task)
    return promptError(
      { page: 'reorder' },
      `task "${state.task}" not found.`,
      'Check short id. Use {"page":"chain"} to browse.',
      '{"help":"reorder"} = change sort order.',
    );
  const sid = shortId(task.id);

  // Get siblings (excluding the task itself)
  const siblings = await getSiblings(db, task.parent ?? null);
  const taskIndex = siblings.findIndex(s => s.id.toString() === task.id.toString());

  if (state.position === undefined) {
    // First call: show current position and ask for new position
    console.log(stepLine({ page: 'reorder', task: sid }));
    console.log('');
    console.log(
      `Step: reorder — reorder ${sid} "${orderText(task)}" among its ${siblings.length} sibling(s)`,
    );
    console.log(`Current position: ${taskIndex} (0-indexed)`);
    console.log('Siblings (in current order):');
    siblings.forEach((s, i) => {
      const marker = i === taskIndex ? '→' : ' ';
      console.log(`  ${marker} ${i}: ${shortId(s.id)} "${orderText(s)}"`);
    });
    console.log(`Add "position": <new-index> (0 to ${siblings.length - 1}) and re-send.`);
    return 0;
  }

  // Validate position
  if (
    !Number.isInteger(state.position) ||
    state.position < 0 ||
    state.position >= siblings.length
  ) {
    return promptError(
      { page: 'reorder', task: sid },
      `"position" must be integer from 0 to ${siblings.length - 1}.`,
      'Send corrected position value.',
      '{"help":"reorder"} = change sort order.',
    );
  }

  if (state.confirm !== true) {
    // Second call: show confirmation
    const newOrder = siblings.map(s => ({ ...s }));
    const [moving] = newOrder.splice(taskIndex, 1);
    newOrder.splice(state.position, 0, moving);

    console.log(stepLine({ page: 'reorder', task: sid, position: state.position }));
    console.log('');
    console.log(
      `Step: reorder — confirm moving ${sid} "${orderText(task)}" to position ${state.position}`,
    );
    console.log('New order will be:');
    newOrder.forEach((s, i) => {
      const marker = i === state.position ? '→' : ' ';
      console.log(`  ${marker} ${i}: ${shortId(s.id)} "${orderText(s)}"`);
    });
    console.log('Add "confirm":true and re-send to proceed. Nothing is reordered yet.');
    console.log(
      resendLine({ page: 'reorder', task: sid, position: state.position, confirm: true }),
    );
    return 0;
  }

  // Execute the reorder
  const newOrder = siblings.map(s => s.id);
  const [moving] = newOrder.splice(taskIndex, 1);
  newOrder.splice(state.position, 0, moving);

  await reorderSiblings(db, task.parent ?? null, newOrder);
  console.log(
    clampVerdict(`✓ reordered ${sid} "${orderText(task)}" to position ${state.position}.`),
  );
  return 0;
}

/**
 * `group` — reparent multiple tasks under a common parent, either one the request NAMES
 * ("parent") or one it CREATES right now ("ask" + "summary", the same new-task draft shape
 * `extract`/`capture` file with). The create path is `groupUnderNewParent` (db/tasks.ts): it
 * inserts the umbrella at the children's own level and enforces the same-parent HARD requirement,
 * so that requirement is validated there and only RENDERED here.
 */
async function runGroup(db: Surreal, state: StepState): Promise<number> {
  const draftTitle = state.ask?.trim();
  const draftSummary = state.summary?.trim();
  if (!state.parent && !draftTitle)
    return promptError(
      { page: 'group' },
      'no parent specified.',
      'Add "parent": "<short-id>" to gather under existing task, or "ask": "<new parent title>" + "summary": "<one line>" to create parent now.',
      '{"help":"group"} = reparent multiple tasks.',
    );
  if (state.parent && draftTitle)
    return promptError(
      { page: 'group' },
      'both existing parent and new-parent draft were given.',
      `Drop "ask"/"summary" to gather under ${state.parent}, or drop "parent" to create new parent instead.`,
      '{"help":"group"} = reparent multiple tasks.',
    );
  if (draftTitle && !draftSummary)
    return promptError(
      { page: 'group', ask: state.ask },
      'new parent has no summary.',
      'Add "summary": "<one line>" — created parent needs both title ("ask") and summary.',
      '{"help":"group"} = reparent multiple tasks.',
    );

  const parent = state.parent
    ? await findTaskByShortId(db, state.parent.replace(/^task:/, ''))
    : undefined;
  if (state.parent && !parent)
    return promptError(
      { page: 'group' },
      `parent "${state.parent}" not found.`,
      'Check short id. Use {"page":"chain"} to browse.',
      '{"help":"group"} = reparent multiple tasks.',
    );
  const parentSid = parent ? shortId(parent.id) : undefined;
  // What every page below calls the destination, and what the STEP JSON echoes back for it.
  const target = parent
    ? `${parentSid} "${orderText(parent)}"`
    : `NEW parent "${orderText({ summary: draftSummary, title: draftTitle! })}"`;
  const targetEcho = parent ? { parent: parentSid } : { ask: state.ask, summary: state.summary };

  if (!state.children) {
    console.log(stepLine({ page: 'group', ...targetEcho }));
    console.log('');
    console.log(`Step: group — gather tasks under ${target}`);
    console.log('Add "children": "<short-id>" or "children": ["id1", "id2", ...] and re-send.');
    return 0;
  }

  const childIds = normalizeList(state.children).map(id => id.replace(/^task:/, ''));
  if (childIds.length === 0)
    return promptError(
      { page: 'group', ...targetEcho },
      'no child tasks specified.',
      'Add at least one child task ID in "children".',
      '{"help":"group"} = reparent multiple tasks.',
    );

  const children: TaskRecord[] = [];
  for (const childId of childIds) {
    const child = await findTaskByShortId(db, childId);
    if (!child)
      return promptError(
        { page: 'group', ...targetEcho, children: state.children },
        `child "${childId}" not found.`,
        'Check short id. All children must be valid tasks.',
        '{"help":"group"} = reparent multiple tasks.',
      );
    children.push(child);
  }

  if (state.confirm !== true) {
    // Confirmation page
    console.log(stepLine({ page: 'group', ...targetEcho, children: state.children }));
    console.log('');
    console.log(`Step: group — confirm moving ${children.length} task(s) under ${target}`);
    console.log('Tasks to group:');
    for (const child of children) {
      console.log(`  ${shortId(child.id)} "${orderText(child)}"`);
    }
    console.log('Add "confirm":true and re-send to proceed. Nothing is grouped yet.');
    console.log(
      resendLine({ page: 'group', ...targetEcho, children: state.children, confirm: true }),
    );
    return 0;
  }

  // Execute the grouping
  try {
    if (parent) {
      for (const child of children) {
        await moveTask(db, child.id, parent.id);
      }
      console.log(
        clampVerdict(
          `✓ grouped ${children.length} task(s) under ${parentSid} "${orderText(parent)}".`,
        ),
      );
    } else {
      const created = await groupUnderNewParent(
        db,
        children.map(c => c.id),
        { title: draftTitle!, summary: draftSummary! },
      );
      console.log(
        clampVerdict(
          `✓ created parent ${shortId(created.id)} "${orderText(created)}" — grouped ${children.length} task(s) under it.`,
        ),
      );
    }
  } catch (err) {
    if (err instanceof Error && (err.message.includes('Cycle') || err.message.includes('cycle'))) {
      return promptError(
        { page: 'group', ...targetEcho, children: state.children },
        'cannot move to descendant of any child (would create cycles).',
        'Pick parent that is not descendant of any child.',
        '{"help":"group"} = reparent multiple tasks.',
      );
    }
    // The same-parent HARD requirement, refused by `groupUnderNewParent` BEFORE it inserts
    // anything — so nothing was created, and the fix is to level the children first.
    if (err instanceof Error && err.message.includes('do not share the same parent')) {
      return promptError(
        { page: 'group', ...targetEcho, children: state.children },
        'children do not share same parent, so there is no level for new parent to slot into. Nothing was created.',
        `Move them to same parent first ({"page":"move","task":"<short-id>","parent":"<short-id>"}), then re-send. Current parents: ${children
          .map(c => `${shortId(c.id)} → ${c.parent ? shortId(c.parent) : '(root)'}`)
          .join(', ')}.`,
        '{"help":"group"} = reparent multiple tasks.',
      );
    }
    throw err;
  }
  return 0;
}

/** `search` — semantic task search (read-only). */
async function runSearch(db: Surreal, state: StepState): Promise<number> {
  if (!state.query || state.query.trim() === '') {
    console.log(stepLine({ page: 'search' }));
    console.log('');
    console.log('Step: search — add "query": "<free text>" for semantic search over all tasks.');
    return 0;
  }
  // An id is an EXACT key, and this page ranks by MEANING: a bare short id used to be embedded as
  // prose and answered with ten unrelated rows at 0.24–0.45 similarity, with no hint that a
  // lookup had not been attempted (measured on eight different ids). Short-circuit it — a hit
  // prints the row and points at the reader, a miss says plainly that ids are not searchable
  // rather than returning noise that reads as proof the record does not exist.
  const bareId = state.query.trim();
  if (/^[0-9a-z]{20}$/.test(bareId)) {
    const exact = await findTaskByShortId(db, bareId);
    console.log(stepLine({ page: 'search', query: state.query }));
    console.log('');
    if (exact) {
      const states = await effectiveStatesFor(db, [exact]);
      console.log(`"${bareId}" is task id, not query — exact match:`);
      console.log(`  ${taskRowFrom(exact, states)}`);
      console.log(`Read it in full: {"page":"show","task":"${bareId}"}`);
      return 0;
    }
    const ctx = await findContextByShortId(db, bareId);
    console.log(
      ctx
        ? `"${bareId}" is SHARED-CONTEXT row, not task — read it with {"page":"context","query":"<a word of its text>"}.`
        : `"${bareId}" looks like short id, and no task carries it. Ids are exact keys — this page ranks by MEANING and can never match one, so miss here is NOT evidence record is gone.`,
    );
    console.log('Read task by id: {"page":"show","task":"<short-id>"}.');
    if (!ctx) console.log('Search by CONTENT instead: {"page":"search","query":"<free text>"}.');
    return 0;
  }
  const results = await searchTasks(db, state.query);
  // Search is the READ agents reach for when they need to know whether a task is still blocked,
  // so its rows must carry the effective state — the ranked hits alone cannot supply it (a hit's
  // children need not be hits themselves), hence the full-table map.
  const states = await effectiveStatesFor(
    db,
    results.map(r => r.task),
  );
  console.log(stepLine({ page: 'search', query: state.query }));
  console.log('');
  console.log(
    results.length === 0
      ? 'No matches.'
      : results
          .map(r => `${taskRowFrom(r.task, states)}  (similarity ${r.similarity.toFixed(2)})`)
          .join('\n'),
  );
  return 0;
}

/**
 * `thoughts` — AGENT-ONLY on-demand read of Claude's own saved statements (spec qmc77f2: no
 * user-facing UI, no always-rendered block; a triage/task agent pulls this when it needs it).
 * Never wired into the router, the triage page, or any gate — reachable only by an explicit
 * `{"page":"thoughts"}` call. Optional "query" substring-filters the text (case-insensitive);
 * omitted → the most recent `limit` (default 20) Claude rows.
 */
async function runThoughts(db: Surreal, state: StepState): Promise<number> {
  const limit = typeof state.limit === 'number' && state.limit > 0 ? state.limit : 20;
  const rows = await listClaudeMessages(db, limit);
  const query = typeof state.query === 'string' ? state.query.trim().toLowerCase() : '';
  const filtered = query ? rows.filter(m => m.text.toLowerCase().includes(query)) : rows;
  console.log(stepLine({ page: 'thoughts', ...(query ? { query: state.query } : {}) }));
  console.log('');
  console.log(
    filtered.length === 0
      ? 'No Claude-authored statements found.'
      : filtered.map(fencedMessage).join('\n'),
  );
  return 0;
}

// ─── topic (the per-tag index of reusable context) ───────────────────────────

/**
 * One entry as every surface of the page prints it: its handle, then its text VERBATIM.
 *
 * Never clamped, never re-wrapped, and continuation lines are NOT re-indented — returning the
 * context exactly as it was authored is the whole product of this store, and the next reader of
 * these lines is a worker being briefed from them, not only a human skimming a list. The handle
 * therefore sits on its own line whenever the text has more than one, so the prefix cannot eat
 * into the first line's indentation either.
 */
/** `"a"` or `"a", "b"` — every tag an entry is filed under, for a line that names where it lives. */
function quotedTags(entry: TopicRecord): string {
  return entry.tags.map(tag => `"${tag}"`).join(', ');
}

/** The handle carries EVERY tag the entry is filed under, so a reader briefed with it through one
 *  tag sees the others (user note dx0697db). */
function topicEntryLines(entry: TopicRecord): string[] {
  const handle = `  [${shortId(entry.id)}] (tags: ${entry.tags.join(', ')})`;
  const lines = entry.text.split('\n');
  if (lines.length === 1) return [`${handle} ${entry.text}`];
  return [handle, ...lines];
}

/**
 * An entry as the task brief prints it: title, then its stored one-line `rule`. The body is
 * evidence (measured ~62% of entry text, `utix2iuuu1hbzv6mlzc3`), loaded on demand through
 * `topicIds`. `full` says whether the two lines left anything out.
 */
function topicRuleLines(entry: TopicRecord): { lines: string[]; full: boolean } {
  const text = entry.text.trim();
  const [title = '', ...rest] = text.split('\n');
  const rule = entry.rule?.trim() ?? '';
  const lines = [`  [${shortId(entry.id)}] ${title.trim()}  · tags: ${entry.tags.join(', ')}`];
  if (rule !== '') lines.push(`    ${rule}`);
  const body = rest.join('\n').replace(/\s/g, '');
  return { lines, full: body === '' || body === rule.replace(/\s/g, '') };
}

/**
 * `topic` — the per-tag INDEX of reusable context: rules, patterns, preferences and standing
 * answers, filed under the subject they are about (`ui`) instead of under a task.
 *
 * It exists so a thing is said ONCE. The user's ask: "We really need this, so that we didn't have
 * to repeat over and over the same rules, patterns, approaches". A `{"page":"discovery"}` row is
 * the wrong home for that — it is owned by the tasks that cite it and expires when none do (see
 * `TopicRecord`), so a standing rule kept there dies with the last task that happened to need it.
 *
 *   (nothing)                     the index: every tag that has context, and how much
 *   "tag" / "tags"                read tags back (several = OR) — title and rule per entry, with its
 *                                 id and all its tags
 *   "topicIds" (+ "tag"/"tags")   load the chosen entries in full, verbatim
 *   "tag" + "text"                file an entry under that tag (APPENDS; never overwrites)
 *   "topicId" + "clear"           remove one entry (preview first, then "confirm": true)
 *   "task"                        rank the index against ONE task — what each subject is about,
 *                                 closest first, so the reader can judge which apply
 *   "task" + "tags"               set the ones that do (append-only, index tags only)
 *
 * Writing is append-only on purpose, so a second rule about the UI cannot silently replace the
 * first; `clear` is the correction path, since an index nobody can fix would keep teaching a
 * typo to every task carrying the tag.
 */
/** How many candidates one search prints before it says "and N more". Ten fits a screen; a
 *  reader who wants the rest has the whole index one call away. */
const TOPIC_CANDIDATE_LIMIT = 10;

/** How many unset topics the one-line prompt names at `start`/`show`/`enrich`/`retag`. Enough to
 *  show the reader whether a search is worth a call, short enough to stay one line. */
const TOPIC_PROMPT_NAMES = 3;

/**
 * THE POINTER AT THE INDEX, printed after reviewing a task, when extending its context, and when
 * its tags change. Before starting one, `start` lists the whole index instead
 * (`topicIndexListingLines`).
 *
 * It names the closest UNSET topics rather than only counting them, because a bare "the index has
 * 9 tags" tells a worker nothing about whether looking is worth a call. It prints the CONTEXT of
 * none of them — that is `topicContextLines`, which injects what the task's tags ALREADY carry.
 * This line is about the ones nobody has judged yet, which is why it stays a pointer.
 *
 * Empty index → no lines at all: a tracker nobody has filed anything into must not grow a line of
 * advice on every page.
 *
 * Ranked LEXICALLY (`semantic: false`). `show` and `start` embed nothing today, and the real
 * embedder is a lazy ~345MB load (`embed-model.ts`) — paying it to order three names on a read
 * page is the wrong trade. The deliberate search below ranks with both signals.
 */
async function topicIndexPromptLines(db: Surreal, task: TaskRecord): Promise<string[]> {
  const candidates = await rankTopicsFor(db, embeddingText(task), task.tags, { semantic: false });
  if (candidates.length === 0) return [];
  const sid = shortId(task.id);
  const carried = candidates.filter(c => c.carried).map(c => c.tag);
  const closest = candidates
    .filter(c => !c.carried && c.relevance > 0)
    .slice(0, TOPIC_PROMPT_NAMES)
    .map(c => c.tag);
  const parts = [`Topics — ${candidates.length} tag(s) in index carry standing context`];
  // On `show`, `enrich` and `retag` no entries were printed, so the carried tag names still inform.
  if (carried.length > 0) parts.push(`this task carries ${carried.join(', ')}`);
  if (closest.length > 0) parts.push(`closest unset: ${closest.join(', ')}`);
  return [
    `${parts.join('; ')}.`,
    '  Judge which apply — they hold rules you would otherwise be told again — and set them: ' +
      `{"page":"topic","task":"${sid}"}`,
  ];
}

const PER_ITEM_PATTERN =
  /\beach of (?:the )?(?:top |first |last )?(\d+|two|three|four|five|six|seven|eight|nine|ten)\b/i;

/** Start-page nudge: ACs that measure "each of the top N" items → file one child per item. */
export function perItemSplitLine(sid: string, task: TaskRecord, hasChildren: boolean): string {
  if (hasChildren) return '';
  const hit = [task.title, task.verify ?? '', ...(task.acs ?? [])]
    .map(t => PER_ITEM_PATTERN.exec(t))
    .find(m => m);
  if (!hit) return '';
  return (
    `PER-ITEM WORK: criteria say "${hit[0]}" — N independent items, each with its own measure. ` +
    `File one child per item now, all in ONE Bash command: {"page":"extend","task":"${sid}","ask":"<item>","verify":"<its measure>"}.`
  );
}

/** Any tag can be read mid-task without setting it (`k3n5xw2zy2w9p9aaj57t`) — kept on a start page
 * that lists no match, since the subject a task turns out to need is often not in its words. */
const MID_TASK_TOPIC_LINE =
  '  Mid-task, need rules of tag this task lacks (e.g. how to commit, how to test)? Read that tag any time, no need to set it: {"page":"topic","tag":"<tag>"}; every tag: {"page":"topic"}.';

/**
 * THE INDEX AT SESSION START — every unset tag that matches the task, with its one-line
 * description, printed on `start`, the first page a worker reads (`vh0ot6vdxamb6b0y8gns`).
 *
 * Unlike `topicIndexPromptLines` it has no three-name cap: a worker judges a topic by its
 * description, so every match is in front of it. Tags with no match, and tags the task already
 * carries, are left out; the whole index is one {"page":"topic"} away. No match → only the
 * mid-task pointer; nothing unset in the index → no lines.
 */
async function topicIndexListingLines(db: Surreal, task: TaskRecord): Promise<string[]> {
  const candidates = await rankTopicsFor(db, embeddingText(task), task.tags, { semantic: false });
  // Matching, unset tags only: carried ones were printed in full by `topicContextLines`, and the
  // rest of the index was 14.7% of each start page, measured 2026-10-24 (k78fldl362tpw52jqew5).
  const offer = candidates.filter(c => !c.carried && c.relevance > 0);
  if (offer.length === 0) return candidates.some(c => !c.carried) ? [MID_TASK_TOPIC_LINE] : [];
  const sid = shortId(task.id);
  const column = Math.max(...offer.map(c => c.tag.length)) + 2;
  return [
    'Topics matching this task. Each holds rules already given for its subject: read one before working on it — {"page":"topic","tag":"<tag>"}.',
    ...offer.map(c => `  ${c.tag.padEnd(column)}·  ${c.description}`),
    `  Set ones this task is about: {"page":"topic","task":"${sid}","tags":[${offer.map(c => JSON.stringify(c.tag)).join(',')}]}`,
    MID_TASK_TOPIC_LINE,
  ];
}

/**
 * THE INJECTION — everything the index holds under the topics this task CARRIES, verbatim, printed
 * into the brief the worker reads before it builds anything.
 *
 * This is the half the store was written for. The user's ask: "each task could look up once what is
 * relevant, and load it into context. We really need this, so that we didn't have to repeat over
 * and over the same rules, patterns, approaches". `topicIndexPromptLines` points a reader AT the
 * index and `runTopicForTask` is where it judges and tags; neither of them tells the next worker
 * anything, and the next worker is the one that would otherwise be told the rule again by hand.
 *
 * Title and rule sentence only, cut from the authored text, never paraphrased — see
 * `topicRuleLines`. A rule paraphrased into a brief is a different rule, and the worker has no way
 * to tell which one it is being held to. The evidence behind each rule is one `topicIds` call away.
 *
 * Only tags the index HOLDS something under appear: a task's `tags` also carry whatever
 * `capture`/`triage`/`retag` wrote, and naming those here would print a header over nothing.
 *
 * The correction call rides along because this is the surface where a wrong rule DOES damage —
 * the worker reading it is about to act on it, and a worker that cannot see how to fix the index
 * works around the rule instead, silently, leaving the next worker to hit the same wall.
 */
/** What each moment is called on its pages. */
const MOMENT_NAME: Record<GuidanceMoment, string> = {
  start: 'TASK START',
  progress: 'EACH PROGRESS LOG',
  end: 'TASK END',
};

/** The moment an invalid `at` most likely meant — `"complete"` is the end, `"begin"` the start — so
 *  the refusal can name the one call to send. Undefined when nothing fits. */
function momentMeant(at: unknown): GuidanceMoment | undefined {
  if (typeof at !== 'string') return undefined;
  const word = at.toLowerCase();
  if (/end|complet|finish|done|close|final/.test(word)) return 'end';
  if (/start|begin|open|init/.test(word)) return 'start';
  if (/progress|log|update|step/.test(word)) return 'progress';
  return undefined;
}

/**
 * The user's rules for one MOMENT of a task worker's run (`moment/*`, see `MOMENT_TAGS`) that fit
 * this task: subject-free ones, and ones under a subject tag the task carries.
 */
async function momentRules(
  db: Surreal,
  task: TaskRecord,
  moment: GuidanceMoment,
): Promise<TopicRecord[]> {
  const own = task.tags ?? [];
  return (await listMomentEntries(db, moment, 'task')).filter(entry => {
    const subjects = entry.tags.filter(tag => !isScopeTag(tag));
    return subjects.length === 0 || subjects.some(tag => own.includes(tag));
  });
}

/**
 * A moment's rules in full, verbatim, on the page that IS the moment (start, progress, complete) —
 * nothing to pick, read or acknowledge: the old tag menu cost ~1.75 extra turns a task (audit
 * 9ptvq77m19ax5z6vxd5g: 112 moment turns = 3.9% of tokens). No rule fits → no lines.
 */
async function momentLines(
  db: Surreal,
  task: TaskRecord,
  moment: GuidanceMoment,
  { subjectOnly = false } = {},
): Promise<string[]> {
  const rules = (await momentRules(db, task, moment)).filter(
    entry => !subjectOnly || !isSubjectFree(entry),
  );
  if (rules.length === 0) return [];
  return [
    `USER RULES, ${MOMENT_NAME[moment]} — do each. Each covers only folder holding this .guide ("commit" = files under it):`,
    ...rules.flatMap(topicEntryLines),
    '',
  ];
}

/** `[moment <at>] rules shown` in the work log, written after this run started. */
function momentShown(task: TaskRecord, moment: GuidanceMoment): boolean {
  const since = task.started_at ? msOf(task.started_at) : 0;
  const mark = `] [moment ${moment}] rules shown`;
  return (task.work_log ?? []).some(entry => {
    const at = entry.indexOf(mark);
    return at > 0 && entry.startsWith('[') && Date.parse(entry.slice(1, at)) >= since;
  });
}

/**
 * `moment` — read-only: the user's rules for one moment, in full. The start, progress and complete
 * pages already print them, so a worker never needs this page; it is for looking them up again.
 */
async function runMoment(db: Surreal, state: StepState): Promise<number> {
  const { task, error } = await resolveTask(db, state.task);
  const at = state.at as GuidanceMoment;
  const usage = '{"help":"moment"} = user rules for task start, progress log, task end.';
  if (!task)
    return promptError(
      { page: 'moment' },
      error ?? 'task not found.',
      'Send: {"page":"moment","task":"<short-id>","at":"start|progress|end"}',
      usage,
    );
  const sid = shortId(task.id);
  if (!(GUIDANCE_MOMENTS as readonly string[]).includes(at)) {
    const meant = momentMeant(state.at);
    return promptError(
      { page: 'moment', task: sid },
      `${state.at === undefined ? '"at" missing' : `"at":${JSON.stringify(state.at)} is not a moment`}. ` +
        `"at" must be one of ${GUIDANCE_MOMENTS.map(m => `"${m}" (${MOMENT_NAME[m].toLowerCase()})`).join(', ')}.`,
      meant
        ? `Send: {"page":"moment","task":"${sid}","at":"${meant}"}`
        : GUIDANCE_MOMENTS.map(m => `Send: {"page":"moment","task":"${sid}","at":"${m}"}`).join(
            '\n',
          ),
      usage,
    );
  }
  console.log(stepLine({ page: 'moment', task: sid, at }));
  console.log('');
  const lines = await momentLines(db, task, at);
  if (lines.length === 0) console.log(`No user rules, ${MOMENT_NAME[at]}, fit ${sid}. Go on.`);
  for (const line of lines) console.log(line);
  return 0;
}

/**
 * Whether this run's system prompt already holds `lane`'s `lane-rules` page. The harness sets
 * `GUIDE_LANE_RULES` only when it put that page there, so a user's shell, or a run whose read of it
 * failed, still gets every rule on the start page.
 */
function laneRulesInPrompt(lane: GuidanceLane): boolean {
  return process.env.GUIDE_LANE_RULES === lane;
}

/** A moment entry that reaches every task: no subject tag beside its scope tags. */
function isSubjectFree(entry: TopicRecord): boolean {
  return entry.tags.every(isScopeTag);
}

/** Groups of standing entries as the brief prints them, and the ids whose detail was cut. */
function standingBlocks(carried: { tag: string; entries: TopicRecord[] }[]): {
  blocks: string[];
  cut: string[];
} {
  const cut: string[] = [];
  const blocks = carried.flatMap(({ tag, entries }) => [
    `  ${tag} — ${entries.length} entr${entries.length === 1 ? 'y' : 'ies'}`,
    ...entries.flatMap(entry => {
      const { lines, full } = topicRuleLines(entry);
      if (!full) cut.push(shortId(entry.id));
      return lines;
    }),
  ]);
  return { blocks, cut };
}

function cutDetailLines(cut: readonly string[]): string[] {
  return cut.length === 0
    ? []
    : [
        `  Why, examples and detail are left out to save tokens. Need them? {"page":"topic","topicIds":[${cut.map(id => JSON.stringify(id)).join(',')}]} — keep only ids you need.`,
      ];
}

const FIX_RULE_LINE =
  '  Rule wrong or out of date? Fix shared base, never work around it, or next worker hits same problem. Remove it: {"page":"topic","topicId":"<the [t......] id above>","clear":true}.';

/** What every run of `lane` reads alike: `all-work` and the lane's own tag, no task tags. */
function laneStanding(
  db: Surreal,
  lane: GuidanceLane,
): Promise<{ tag: string; entries: TopicRecord[] }[]> {
  return listTopicEntriesForTags(db, briefTopicTags([], lane), { lane });
}

async function topicContextLines(
  db: Surreal,
  task: TaskRecord,
  lane: GuidanceLane,
): Promise<string[]> {
  let carried = await listTopicEntriesForTags(db, briefTopicTags(task.tags ?? [], lane), { lane });
  const inPrompt = laneRulesInPrompt(lane);
  if (inPrompt) {
    const shared = new Set(
      (await laneStanding(db, lane)).flatMap(g => g.entries.map(e => String(e.id))),
    );
    carried = carried
      .map(({ tag, entries }) => ({ tag, entries: entries.filter(e => !shared.has(String(e.id))) }))
      .filter(g => g.entries.length > 0);
  }
  if (carried.length === 0) return [];
  const { blocks, cut } = standingBlocks(carried);
  if (inPrompt)
    return [
      `STANDING CONTEXT, this task's subject tags — same rule format as STANDING CONTEXT in your system prompt; "all-work" and "${laneTag(lane)}" rules are there.`,
      ...blocks,
      ...cutDetailLines(cut),
      '',
    ];
  return [
    'STANDING CONTEXT — shared base of rules and hints user already gave, kept so workers do not stall or ask user same thing again.',
    `  You get only rules this task needs: ones for its ${carried.length} tag(s) (subject words), plus "all-work" (every worker) and "${laneTag(lane)}" (every ${lane} worker). Rules for other roles are left out.`,
    '  Each rule: [id] title · its tags, then one short line: do A, do not do B. Follow each as part of this task. They apply only to this folder (the one holding .guide).',
    ...blocks,
    ...cutDetailLines(cut),
    FIX_RULE_LINE,
    '',
  ];
}

/**
 * `lane-rules` — read-only: what every run of one lane reads alike — `all-work` and the lane's own
 * rules, the task lane's subject-free start rules, and where checks run. The harness puts this page
 * in the lane's system prompt, which the prompt cache shares across runs, and the start page leaves
 * these blocks off for a run that has them (`laneRulesInPrompt`). Measured 2026-10-27: 2,257 of a
 * start page's 9,233 chars were this text, written fresh to the cache by every run
 * (`k06cpotyg4sjsu6w1ude`).
 */
async function runLaneRules(db: Surreal, state: StepState): Promise<number> {
  const lane = (state.role as string | undefined) ?? '';
  if (lane !== 'task' && lane !== 'validate')
    return promptError(
      { page: 'lane-rules' },
      `"role" must be "task" or "validate"${lane === '' ? '' : `, not ${JSON.stringify(lane)}`}.`,
      'Send: {"page":"lane-rules","role":"task"}',
      '{"help":"all"} = every page.',
    );
  const { blocks, cut } = standingBlocks(await laneStanding(db, lane));
  if (blocks.length > 0)
    for (const line of [
      `STANDING CONTEXT, every ${lane} run — shared base of rules and hints user already gave, kept so workers do not stall or ask user same thing again.`,
      `  "all-work" (every worker) and "${laneTag(lane)}" (every ${lane} worker). Start page adds rules for task's own subject tags.`,
      '  Each rule: [id] title · its tags, then one short line: do A, do not do B. Follow each as part of task. They apply only to this folder (the one holding .guide).',
      ...blocks,
      ...cutDetailLines(cut),
      FIX_RULE_LINE,
    ])
      console.log(line);
  if (lane !== 'task') return 0;
  const start = (await listMomentEntries(db, 'start', 'task')).filter(isSubjectFree);
  if (start.length > 0)
    for (const line of [
      `USER RULES, ${MOMENT_NAME.start}, every task — do each before work begins. Each covers only folder holding this .guide ("commit" = files under it). Start page adds ones for task's subject tags:`,
      ...start.flatMap(topicEntryLines),
    ])
      console.log(line);
  console.log(`CHECKS — "check" and acChecks of complete page: ${checkCwdNote()}`);
  return 0;
}

/**
 * `topic` + `task` — the index READ AGAINST one task: what each subject is about, closest first,
 * and the call that sets the ones the reader judges to apply.
 *
 * Split from `runTopic` because it is the page's other half: everything else on `topic` addresses
 * the index itself (file an entry, read a tag, remove one), and these two addresses a TASK. The
 * two halves are refused in one call for the same reason — a payload carrying both says two
 * different things, and guessing which was meant would write the wrong one.
 */
async function runTopicForTask(db: Surreal, state: StepState): Promise<number> {
  const conflicts: string[] = [];
  if (state.tag !== undefined) conflicts.push('"tag"');
  if (state.text !== undefined) conflicts.push('"text"');
  if (state.topicId !== undefined) conflicts.push('"topicId"');
  if (state.topicIds !== undefined) conflicts.push('"topicIds"');
  if (state.clear !== undefined) conflicts.push('"clear"');
  if (conflicts.length > 0)
    return promptError(
      { page: 'topic', task: state.task },
      `"task" cannot be combined with ${conflicts.join(', ')}.`,
      '"task" searches index FOR that task and sets what applies; "tag"/"text"/"topicId" ' +
        'read and write index itself. Send one or other.',
      '{"help":"topic"} = per-tag index of reusable context.',
    );

  const ref = (state.task ?? '').replace(/^task:/, '');
  const task = await findTaskByShortId(db, ref);
  if (!task)
    return promptError(
      { page: 'topic', task: ref },
      `task "${ref}" not found.`,
      'Check short id. Ids are exact keys — {"page":"search"} ranks by MEANING and cannot find one.',
      '{"help":"topic"} = per-tag index of reusable context.',
    );

  const indexed = await listTopicTags(db);
  const wanted = [
    ...new Set(
      normalizeList(state.tags)
        .map(normalizeTopicTag)
        .filter(t => t !== ''),
    ),
  ];
  if (wanted.length > 0) return assignTopicTags(db, task, wanted, indexed);
  return showTopicCandidates(db, task);
}

/**
 * SET the topics a reader judged to apply — append-only on the task's tags, and all-or-nothing.
 *
 * Only tags the index actually carries: this page exists to connect a task to standing context,
 * so a tag nothing is filed under would connect it to nothing while looking like it had worked.
 * A plain tag with no context behind it is `retag`'s job, and the refusal says so.
 *
 * All-or-nothing because a half-applied call is the one state a retry cannot reason about: the
 * caller would not know which half landed, and re-sending would look like a fresh mistake.
 */
async function assignTopicTags(
  db: Surreal,
  task: TaskRecord,
  wanted: string[],
  indexed: { tag: string; entries: number }[],
): Promise<number> {
  const sid = shortId(task.id);
  const known = new Map(indexed.map(t => [t.tag, t.entries]));
  const unknown = wanted.filter(t => !known.has(t));
  if (unknown.length > 0)
    return promptError(
      { page: 'topic', task: sid, tags: wanted },
      `nothing is filed under ${unknown.map(t => `"${t}"`).join(', ')} — no tag was applied.`,
      indexed.length === 0
        ? 'Index is empty. File context first: {"page":"topic","tag":"<subject>","text":"<title>\\n<detail>","rule":"<one line>"}.'
        : `Index carries: ${indexed.map(t => t.tag).join(', ')}. File context under new ` +
            'subject first ({"page":"topic","tag":"<subject>","text":"<title>\\n<detail>","rule":"<one line>"}), or apply a ' +
            'plain tag that carries none with {"page":"retag"}.',
      '{"help":"topic"} = per-tag index of reusable context.',
    );

  const already = wanted.filter(t => task.tags.includes(t));
  const added = wanted.filter(t => !task.tags.includes(t));
  if (added.length > 0) await updateTaskFields(db, task.id, { tags: [...task.tags, ...added] });

  console.log(stepLine({ page: 'topic', task: sid, tags: wanted }));
  console.log('');
  const withCount = (t: string): string => {
    const n = known.get(t) ?? 0;
    return `${t} (${n} entr${n === 1 ? 'y' : 'ies'})`;
  };
  if (added.length > 0)
    console.log(
      clampVerdict(`✓ ${sid} "${orderText(task)}" now carries ${added.map(withCount).join(', ')}.`),
    );
  if (already.length > 0)
    console.log(`  already carried: ${already.join(', ')} — nothing written twice.`);
  console.log(`Read task back: {"page":"show","task":"${sid}"}.`);
  console.log(`Search index again whenever its tags change: {"page":"topic","task":"${sid}"}.`);
  return 0;
}

/** The candidate list itself — every tag that carries context, closest first, each with the one
 *  line that says what it is about. Nothing is applied and nothing is hidden: the reader judges. */
async function showTopicCandidates(db: Surreal, task: TaskRecord): Promise<number> {
  const sid = shortId(task.id);
  const candidates = await rankTopicsFor(db, embeddingText(task), task.tags);
  console.log(stepLine({ page: 'topic', task: sid }));
  console.log('');
  if (candidates.length === 0) {
    console.log('Step: topic — index is empty. Nothing has been filed under any tag yet.');
    console.log('');
    console.log(
      'File first entry: {"page":"topic","tag":"<subject>","text":"<title>\\n<detail>","rule":"<one line>"}.',
    );
    return 0;
  }
  console.log(
    clampVerdict(
      `Step: topic — ${candidates.length} tag(s) in index, closest first for ${sid} "${orderText(task)}":`,
    ),
  );
  const shown = candidates.slice(0, TOPIC_CANDIDATE_LIMIT);
  const column = Math.max(...shown.map(c => c.tag.length)) + 2;
  for (const c of shown) {
    const count = `${c.entries} entr${c.entries === 1 ? 'y' : 'ies'}`;
    console.log(
      `  ${c.tag.padEnd(column)}${c.relevance.toFixed(2)}  ${count}  ·  ${c.description}`,
    );
  }
  if (candidates.length > shown.length)
    console.log(`  … ${candidates.length - shown.length} more — whole index: {"page":"topic"}.`);
  const carried = candidates.filter(c => c.carried).map(c => c.tag);
  if (carried.length > 0) console.log(`  already on this task: ${carried.join(', ')}`);
  console.log('');
  console.log(
    'Score orders list, it does not decide it — judge topic way you judge skill ' +
      'by its description, and read its entry titles before you set it: {"page":"topic","tag":"<tag>"}.',
  );
  const offer = shown.filter(c => !c.carried).map(c => c.tag);
  console.log(
    offer.length === 0
      ? 'This task already carries every topic listed above.'
      : `Set ones that apply: {"page":"topic","task":"${sid}","tags":[${offer.map(t => JSON.stringify(t)).join(',')}]}`,
  );
  return 0;
}

async function runTopic(db: Surreal, state: StepState): Promise<number> {
  // The index read AGAINST a task, and the tags set on it — the page's other half.
  if (state.task !== undefined) return runTopicForTask(db, state);

  if (state.splitInto !== undefined) return splitTopic(db, state);

  // Removing one entry — the correction path. Preview first (like `delete-context`): the caller
  // sees the exact text it is about to take out of every future brief before it goes.
  if (state.topicId || state.clear === true) {
    if (!state.topicId)
      return promptError(
        { page: 'topic', clear: true },
        'no entry named.',
        'Add "topicId": "<entry handle>" — [t......] id printed beside each entry.',
        '{"help":"topic"} = per-tag index of reusable context.',
      );
    const entry = await findTopicEntryById(db, state.topicId);
    if (!entry)
      return promptError(
        { page: 'topic', topicId: state.topicId },
        `no topic entry "${state.topicId}" found.`,
        'Read tag back to see its entry ids: {"page":"topic","tag":"<tag>"}.',
        '{"help":"topic"} = per-tag index of reusable context.',
      );
    if (state.clear !== true) {
      console.log(stepLine({ page: 'topic', topicId: state.topicId }));
      console.log('');
      console.log(`Step: topic — entry ${shortId(entry.id)} under ${quotedTags(entry)}:`);
      for (const line of topicEntryLines(entry)) console.log(line);
      console.log('');
      console.log(
        `Remove it: {"page":"topic","topicId":"${shortId(entry.id)}","clear":true,"confirm":true}.`,
      );
      return 0;
    }
    if (state.confirm !== true) {
      console.log(stepLine({ page: 'topic', topicId: state.topicId, clear: true }));
      console.log('');
      console.log(`Step: topic — this would remove one entry from ${quotedTags(entry)}:`);
      for (const line of topicEntryLines(entry)) console.log(line);
      console.log('');
      console.log('Nothing was written. Add "confirm": true to remove it. Irreversible.');
      return 0;
    }
    await deleteTopicEntry(db, entry.id);
    console.log(`✓ entry ${shortId(entry.id)} removed from ${quotedTags(entry)}.`);
    for (const tag of entry.tags) {
      const left = await listTopicEntries(db, tag);
      console.log(
        left.length === 0
          ? `"${tag}" now has no context — it is off index until something is filed under it again.`
          : `"${tag}" still carries ${left.length} entr${left.length === 1 ? 'y' : 'ies'}.`,
      );
    }
    return 0;
  }

  // "tag" and "tags" name the same thing; several read as OR — any entry filed under one of them.
  const tags = normalizeTopicTags([
    ...(typeof state.tag === 'string' ? [state.tag] : []),
    ...normalizeList(state.tags),
  ]);
  const tagArg = tags.length === 1 ? { tag: tags[0] } : { tags };
  const tagJson = JSON.stringify(tagArg).slice(1, -1);
  const tagNames = tags.map(t => `"${t}"`).join(' or ');

  // The second step of a lookup — the entries the reader chose from a tag's titles, in full.
  if (state.topicIds !== undefined)
    return showChosenTopicEntries(db, tags, normalizeList(state.topicIds));

  // The INDEX — what exists, so a reader can choose among topics before reading any of them.
  if (tags.length === 0) {
    const tags = await listTopicTags(db);
    console.log(stepLine({ page: 'topic' }));
    console.log('');
    if (tags.length === 0) {
      console.log('Step: topic — index is empty. Nothing has been filed under any tag yet.');
    } else {
      console.log(`Step: topic — ${tags.length} topic(s) carry context:`);
      const column = Math.max(...tags.map(t => t.tag.length)) + 2;
      for (const t of tags) {
        console.log(
          `  ${t.tag.padEnd(column)}${t.entries} entr${t.entries === 1 ? 'y' : 'ies'}  ·  read: {"page":"topic","tag":"${t.tag}"}`,
        );
      }
    }
    console.log('');
    console.log(
      'File context under tag: {"page":"topic","tag":"<tag>","text":"<title>\\n<detail>","rule":"<one line>"}.',
    );
    console.log('Tag it way tasks are tagged (verbatim match), e.g. "ui" — that is how');
    console.log('task carrying tag finds this context.');
    console.log(
      'Reuse tag listed above before coining one; open text with short declarative title line. Rules: {"help":"topic"}.',
    );
    return 0;
  }

  // Authoring — append one entry under the tag(s).
  if (typeof state.text === 'string' && state.text.trim() !== '') {
    // Refuses a twin of an existing tag (`testing` beside `test`), so this page cannot split one
    // subject in two. Other shapes stay open: context here is filed under task tags verbatim,
    // and those may carry a "/" (`tracker/prose`).
    const rule = typeof state.rule === 'string' ? state.rule : undefined;
    const lineProblem = ruleLineProblem(rule);
    if (lineProblem)
      return promptError(
        { page: 'topic', ...tagArg, text: state.text },
        `${lineProblem} Nothing was filed.`,
        `Resend: {"page":"topic",${tagJson},"text":"<title>\\n<detail>","rule":"<one line>"}.`,
        '{"help":"topic"} = per-tag index of reusable context.',
      );
    const existing = (await listTopicTags(db)).map(t => t.tag);
    const known = [...existing];
    const aliases = await tagAliases(db);
    for (const tag of tags) {
      const picked = pickRuleTag(tag, known, aliases);
      if ('refused' in picked && (picked.twin || picked.scopeWord))
        return promptError(
          { page: 'topic', ...tagArg, text: state.text },
          `${picked.refused} Nothing was filed.`,
          `Tags index carries: ${existing.map(t => `"${t}"`).join(', ')}.`,
          '{"help":"topic"} = per-tag index of reusable context.',
        );
      if (!known.includes(tag)) known.push(tag);
    }
    const echo = { page: 'topic', ...tagArg, text: state.text, rule };
    const mergeIds = normalizeList(state.mergeWith);
    if (mergeIds.length > 0) {
      const olds = await Promise.all(mergeIds.map(id => findTopicEntryById(db, id)));
      const missing = mergeIds.filter((_, i) => !olds[i]);
      if (missing.length > 0)
        return promptError(
          { ...echo, mergeWith: mergeIds },
          `no topic entry ${missing.map(id => `"${id}"`).join(', ')} found — nothing was filed.`,
          'Read tag back for entry ids: {"page":"topic","tag":"<tag>"}.',
          '{"help":"topic"} = per-tag index of reusable context.',
        );
      await describeTags(db, state.tagDescriptions ?? {});
      const merged = await mergeTopicEntries(
        db,
        olds.filter(e => e !== undefined),
        { tags, text: state.text, rule },
      );
      console.log(
        `✓ merged into [${shortId(merged.id)}] under ${quotedTags(merged)} — every line and tag of ${mergeIds.join(', ')} kept.`,
      );
      console.log(
        `Covers separate subjects now? Split it: {"page":"topic","topicId":"${shortId(merged.id)}","splitInto":[{"tags":[...],"text":"<title>\\n<detail>","rule":"<one line>"},...]}.`,
      );
      return 0;
    }
    if (state.distinct !== true) {
      const overlaps = await findOverlappingEntries(db, { tags, text: state.text, rule });
      if (overlaps.length > 0) {
        console.log(stepLine(echo));
        console.log('');
        console.log(`⚠ likely restates existing rule(s) — nothing was filed:`);
        for (const line of overlaps.flatMap(topicEntryLines)) console.log(line);
        console.log('');
        console.log(
          `  Same rule: resend with "mergeWith":[${overlaps.map(e => JSON.stringify(shortId(e.id))).join(',')}] — one entry, every line and tag of both kept.`,
        );
        console.log('  Different rule: resend with "distinct":true.');
        return 1;
      }
    }
    await describeTags(db, state.tagDescriptions ?? {});
    const { entry, created } = await addTopicEntry(db, { tags, text: state.text, rule });
    console.log(
      created
        ? `✓ filed under ${quotedTags(entry)} as [${shortId(entry.id)}].`
        : `✓ already filed as [${shortId(entry.id)}], now under ${quotedTags(entry)} — identical text, nothing written twice.`,
    );
    console.log(`Read it back: {"page":"topic",${tagJson}}.`);
    return 0;
  }

  // Reading tags back — title and one-line rule, as the brief prints them, with every tag each carries.
  const entries = await listTopicEntries(db, tags);
  console.log(stepLine({ page: 'topic', ...tagArg }));
  console.log('');
  if (entries.length === 0) {
    console.log(`Step: topic — nothing is filed under ${tagNames}.`);
    console.log('');
    console.log(
      `File first entry: {"page":"topic",${tagJson},"text":"<title>\\n<detail>","rule":"<one line>"}.`,
    );
    console.log('See what tags do exist: {"page":"topic"}.');
    return 0;
  }
  console.log(
    `Step: topic — ${tagNames} (${entries.length} entr${entries.length === 1 ? 'y' : 'ies'}), each title and rule:`,
  );
  const cut: string[] = [];
  for (const entry of entries) {
    const { lines, full } = topicRuleLines(entry);
    if (!full) cut.push(shortId(entry.id));
    for (const line of lines) console.log(line);
  }
  console.log('');
  console.log('Skip entry whose tags show it is about subject you are not working on.');
  if (cut.length > 0)
    console.log(
      `Reasons, examples and detail: {"page":"topic",${tagJson},"topicIds":[${cut
        .map(id => JSON.stringify(id))
        .join(',')}]} — keep only ids you need.`,
    );
  console.log(
    `Add another: {"page":"topic",${tagJson},"text":"<title>\\n<detail>","rule":"<one line>"}.`,
  );
  console.log('Remove one: {"page":"topic","topicId":"<id above>","clear":true,"confirm":true}.');
  return 0;
}

/**
 * `topic` + `topicId` + `splitInto` — one entry that covers separate subjects becomes several.
 * LOSSLESS (user, msg id5v6t9w): refused, nothing written, unless every line and the rule of the
 * original is said by some part and every tag is carried by some part.
 */
async function splitTopic(db: Surreal, state: StepState): Promise<number> {
  const parts = state.splitInto ?? [];
  const echo = { page: 'topic', topicId: state.topicId, splitInto: parts };
  const help = '{"help":"topic"} = per-tag index of reusable context.';
  const shape = 'Each part: {"tags":[...],"text":"<title>\\n<detail>","rule":"<one line>"}.';
  if (!state.topicId)
    return promptError(
      echo,
      'no entry named — nothing was split.',
      'Add "topicId": "<entry handle>".',
      help,
    );
  const entry = await findTopicEntryById(db, state.topicId);
  if (!entry)
    return promptError(
      echo,
      `no topic entry "${state.topicId}" found.`,
      'Read tag back to see its entry ids: {"page":"topic","tag":"<tag>"}.',
      help,
    );
  if (parts.length < 2)
    return promptError(echo, 'a split needs two parts or more — nothing was split.', shape, help);
  const known = (await listTopicTags(db)).map(t => t.tag);
  const aliases = await tagAliases(db);
  const checked: { tags: string[]; text: string; rule: string }[] = [];
  for (const [i, part] of parts.entries()) {
    const which = `part ${i + 1}: `;
    const tags: string[] = [];
    for (const tag of part.tags ?? []) {
      const picked = pickRuleTag(tag, known, aliases);
      if ('refused' in picked)
        return promptError(echo, `${which}${picked.refused} Nothing was split.`, shape, help);
      tags.push(picked.tag);
      if (!known.includes(picked.tag)) known.push(picked.tag);
    }
    if (tags.length === 0)
      return promptError(echo, `${which}no tag given. Nothing was split.`, shape, help);
    const problem = ruleTextProblem(part.text ?? '') ?? ruleLineProblem(part.rule);
    if (problem) return promptError(echo, `${which}${problem} Nothing was split.`, shape, help);
    checked.push({ tags, text: part.text ?? '', rule: part.rule ?? '' });
  }
  const loss = splitLoss(entry, checked);
  if (loss.lines.length > 0 || loss.tags.length > 0)
    return promptError(
      echo,
      [
        loss.lines.length > 0
          ? `no part says: ${loss.lines.map(l => JSON.stringify(l)).join(', ')}`
          : '',
        loss.tags.length > 0
          ? `no part carries tag ${loss.tags.map(t => `"${t}"`).join(', ')}`
          : '',
      ]
        .filter(Boolean)
        .join('; ') + ' — nothing was split.',
      'Split is lossless: put every line and the rule of the original in some part (verbatim, as its own line), and every tag on some part.',
      help,
    );
  const written = await splitTopicEntry(db, entry, checked);
  console.log(
    `✓ split [${shortId(entry.id)}] into ${written.length} entries, every line and tag kept:`,
  );
  for (const part of written)
    console.log(`  [${shortId(part.id)}] ${topicTitle(part)}  · tags: ${part.tags.join(', ')}`);
  return 0;
}

/**
 * `topic` + `topicIds` — the chosen entries, VERBATIM (`topicEntryLines`), in the order named.
 *
 * All-or-nothing: an id that names no entry, or one filed under none of the `tags` sent, refuses
 * the whole call, so a reader never acts on a partial load it took for the full one.
 */
async function showChosenTopicEntries(db: Surreal, tags: string[], ids: string[]): Promise<number> {
  const tagArg = tags.length === 0 ? {} : tags.length === 1 ? { tag: tags[0] } : { tags };
  const payload = { page: 'topic', ...tagArg, topicIds: ids };
  if (ids.length === 0)
    return promptError(
      payload,
      'no entry named.',
      'Add "topicIds": ["<entry handle>", ...] — [t......] ids tag read prints beside each title.',
      '{"help":"topic"} = per-tag index of reusable context.',
    );
  const found = await Promise.all(ids.map(id => findTopicEntryById(db, id)));
  const missing = ids.filter((_, i) => !found[i]);
  const elsewhere = ids.filter(
    (_, i) => tags.length > 0 && found[i] && !found[i].tags.some(t => tags.includes(t)),
  );
  if (missing.length > 0 || elsewhere.length > 0)
    return promptError(
      payload,
      [
        missing.length > 0 ? `no topic entry ${missing.map(id => `"${id}"`).join(', ')} found` : '',
        elsewhere.length > 0
          ? `${elsewhere.map(id => `"${id}"`).join(', ')} not filed under ${tags.map(t => `"${t}"`).join(' or ')}`
          : '',
      ]
        .filter(Boolean)
        .join('; ') + ' — nothing was loaded.',
      `Read titles for their ids: {"page":"topic",${tags.length > 0 ? JSON.stringify(tagArg).slice(1, -1) : '"tag":"<tag>"'}}.`,
      '{"help":"topic"} = per-tag index of reusable context.',
    );
  const entries = found.filter(e => e !== undefined);
  console.log(stepLine(payload));
  console.log('');
  console.log(
    `Step: topic — ${entries.length} entr${entries.length === 1 ? 'y' : 'ies'}, in full:`,
  );
  for (const line of entries.flatMap(topicEntryLines)) console.log(line);
  console.log('');
  console.log('Remove one: {"page":"topic","topicId":"<id above>","clear":true,"confirm":true}.');
  return 0;
}

/**
 * Dispatch preference over EFFECTIVE states, in the user's own words: "in_progress, open,
 * questions, feedback". `questions` is deliberately absent from the DISPATCHABLE half of that
 * list — a question-parked task is waiting on the USER and nobody can execute it — so it reports
 * as `parked` on the none-line instead of being served as work.
 */
const NEXT_DISPATCHABLE: EffectiveTaskState[] = ['in_progress', 'open', 'feedback'];

/**
 * `next` — ONE dispatchable task, or one none-line. The whole point (user: "the LLM seems to
 * struggle to find next open item, though there must be a clear command to do so. Not a query
 * call"): no agent should have to compose SurrealQL, or read a multi-bucket status board and infer
 * which row is actually workable.
 *
 * Selection is over EFFECTIVE state (`effectiveStates`), so a parent waiting on its own subtasks
 * is never offered — "parent tasks are blocked by children, always". That covers the DOWNWARD
 * direction only: `effectiveState` reads a row's own questions/blockers and its own direct
 * children and never looks UP, so it also used to offer the open CHILD of a question-parked
 * parent — work whose blocking decision sits one level above it, which the router has always
 * pruned. `selectionView` supplies the missing upward half (and the precedence below), so this
 * page and `nextLeaf` answer with the SAME two facts rather than two selection rules that drift.
 *
 * Ordered by `NEXT_DISPATCHABLE` (the user's sketch: an already-claimed task is what to resume,
 * and `start` refuses any other task while one is in progress), then by EFFECTIVE rank, then
 * `created_at` DESC (newest first). Reading rank is what keeps the closing `Work it:` line honest:
 * the router's own pick is always among the candidates here, so a rank-sorted pick can never be
 * the outranked task `start` would refuse.
 *
 * Display only: unlike `start`/the router's pick, this page NEVER claims the task. It is safe to
 * use as a probe, which is exactly what `role:"task"` on the router is not.
 */
async function runNext(db: Surreal, state: StepState): Promise<number> {
  const lane = state.role ? { role: state.role } : {};
  await ensureParallelResearch(db, stepProjectRoot());
  // The LIVE rows — every candidate this page can possibly serve, and the only rows its none-line
  // counts (`effectiveState` passes `done`/`archived` straight through, so a terminal row is never
  // `blocked` or `questions`). The filter is spelled positively because `!=` cannot use the
  // `task_state` index (see `LIVE_STATES`); the full `SELECT * FROM task` this replaced also
  // shipped every embedding.
  //
  // Pre-filtering used to be the trap: `effectiveStates` derives parent/child gating from the rows
  // it is HANDED, so a filtered array made a parent with open children look like a childless leaf
  // — a blocked parent served as dispatchable work. `effectiveStatesFor` takes the children from
  // the database instead, and `selectionViewFor` takes the ancestor chains and the marked rows, so
  // both answers are the full-table ones over a fraction of the rows.
  const [rows] = await db.query<[TaskRecord[]]>(
    `SELECT * OMIT embedding FROM task WHERE state IN ${LIVE_STATES} ORDER BY created_at DESC, id DESC`,
  );
  const tasks = rows ?? [];
  const states = await effectiveStatesFor(db, tasks);
  const { ranks, unreachable } = await selectionViewFor(db, tasks);
  const stateRank = (task: TaskRecord): number => {
    const effective = states.get(task.id.toString());
    return effective === undefined ? -1 : NEXT_DISPATCHABLE.indexOf(effective);
  };
  // Marked before unmarked, strongest first — the same tie-break `sortSiblings` gives the router,
  // spelled out rather than done in arithmetic so two unmarked rows compare equal instead of NaN.
  const byRank = (a: TaskRecord, b: TaskRecord): number => {
    const ra = ranks.get(a.id.toString());
    const rb = ranks.get(b.id.toString());
    if (ra === rb) return 0;
    if (ra === undefined) return 1;
    if (rb === undefined) return -1;
    return ra - rb;
  };

  const dispatchable = tasks.filter(t => stateRank(t) >= 0);
  // The upward prune, done with the ROUTER's own answer — not a second copy of the rule.
  const candidates = dispatchable.filter(t => !unreachable.has(t.id.toString()));
  // `sort` is stable and `tasks` arrived newest-first, so equal state and equal rank still fall
  // back to `created_at` DESC.
  const pick = [...candidates].sort((a, b) => stateRank(a) - stateRank(b) || byRank(a, b))[0];

  console.log(stepLine({ page: 'next', ...lane }));
  console.log('');
  if (!pick) {
    const blocked = tasks.filter(t => states.get(t.id.toString()) === 'blocked').length;
    const parked = tasks.filter(t => states.get(t.id.toString()) === 'questions').length;
    // Named explicitly, because it is the one bucket the reader cannot infer from the other two:
    // these rows ARE open work, withheld only because something above them is parked or blocked.
    const pruned = dispatchable.length - candidates.length;
    const under = pruned > 0 ? `, ${pruned} under parked or blocked ancestor` : '';
    console.log(`none — ${blocked} blocked, ${parked} parked on questions${under}`);
    return 0;
  }
  const sid = shortId(pick.id);
  const effective = states.get(pick.id.toString());
  // State-aware close: an OPEN pick is started with `start`, but an IN-PROGRESS pick (a worker
  // interrupted mid-run, its task still carrying the handoff `work_log`) must be RESUMED, and the
  // resume path is the bare `work` page — `start` on an already-started task is a restart in
  // spirit even where `claimRefusal` allows it (task qbaxgvf6covzp6wgs87d went that way once:
  // the resumed worker re-read the brief as fresh and dropped the logged progress).
  const resume = effective === 'in_progress';
  // Rendered through `taskRowFrom` — the ONE listing layout — rather than interpolating the raw
  // title, which printed the whole filing and pushed the `Work it:` payload this page exists to
  // hand over 40+ physical lines off-screen (measured 2026-09-06, task 60a8d0mxxmfiaij5vpqu). No
  // new clamper: the row is only the row, so it is `taskRow`-shaped, and going through the shared
  // layout also gives it the `[<state>]` bracket every other listing carries. The `Pick: ` label
  // is the ROUTER's own wording for the same answer (see the dispatch branch below): `next` is
  // the non-claiming twin of that branch, so the two pages read identically, and the label is
  // what says "this row IS the answer" instead of leaving a lone indented row on a page with no
  // list.
  console.log(`Pick: ${taskRowFrom(pick, states)}`);
  console.log('');
  console.log(
    resume
      ? 'Resume it: {"page":"work","role":"task"} — this task is already in-progress; bare work call re-renders it with its work log.'
      : `Work it: {"page":"start","task":"${sid}"}`,
  );
  return 0;
}

// ─── router ──────────────────────────────────────────────────────────────────

/**
 * The work page: everything a worker needs to execute ONE named task (ACs, ancestry, subtasks,
 * linked messages, decisions). Display only — it never changes task state.
 *
 * `task` is resolved by the CALLER, so the page renders whatever it is handed: the router's
 * `active` task on a bare resume, or the id a `{"page":"work","task":"<id>"}` request named.
 * Every line below reads from that one record — reading `activeTask` again anywhere in here is
 * how the explicit id used to be dropped (task tykc0mns29t6o55jrua2).
 */
/** The stored states in which a task is CLOSED — the work page renders these as a read of
 * finished work rather than as live work to finish. Named rather than inlined so the two terminal
 * values stay one list checked against `TaskState`. */
const CLOSED_STATES = ['done', 'archived'] as const satisfies readonly TaskState[];

async function renderWorkPage(
  db: Surreal,
  task: TaskRecord,
  state: StepState,
  lane: { role?: string },
): Promise<number> {
  const sid = shortId(task.id);
  // Same guard the handout page carries, for the same reason: `work` is the RESUME surface, so a
  // task whose ask is empty reaches a worker through this door too, and silence here reads exactly
  // as it does on `start`. See `unreadableAskRefusal`.
  if (isUnreadableAsk(task)) return unreadableAskRefusal(sid, { page: 'work', task: sid, ...lane });
  for (const line of justCloseLines(task.dx_notes)) console.log(line);
  console.log(stepLine({ page: 'work', task: sid, ...lane }));
  console.log('');
  await flushChangeNotice(db, task.id);
  pendingReviewLine(task, sid);
  console.log(`Work: ${sid} "${orderText(task)}" [${task.state}]${progressSince(task)}`);
  // ABOVE the read-the-whole-page hint: the current note may be the one saying not to.
  for (const line of briefNoteLines(task.dx_notes, sid)) console.log(line);
  for (const line of fullBodyReadLine(sid, task, '')) console.log(line);
  if (task.verify) console.log(`Verify: ${task.verify}`);
  // A worker re-entering with a bare `{"role":"task"}` lands HERE, not on `start` — the parent
  // starts the task before dispatching, so `start`'s brief is scrollback the fresh worker never
  // saw. Without these lines the ACs are persisted but unreachable to the one agent that needs
  // them: this page is its entire contract.
  //
  // ABOVE the work log, never below it. The log is append-only and the criteria used to sit behind
  // the whole of it, so on a long-running task a caller that truncates delivered a resume page
  // carrying no contract at all — the failure `askFirstLines` documents, reached through the other
  // door.
  for (const line of acceptanceCriteria(task, '')) console.log(line);
  for (const line of mergeCheckLines(sid, task, '')) console.log(line);
  for (const line of await completionReceiptLines(db, task)) console.log(line);
  for (const line of await linkedContextLines(db, task, sid)) console.log(line);
  // Handoff log — see the same block on `start`. The WORK page is the resume surface (a worker
  // re-entering with a bare `{"role":"task"}` lands here, not on `start`), and this is the ONLY
  // place an in-progress task's own record of what was already done is available to a resumed
  // worker. Without it, "resume" would mean restarting blind: the interrupted run's progress is
  // persisted but unreachable to the one agent that needs it. BOUNDED — see `workLogLines`.
  for (const line of workLogLines(task, sid)) console.log(line);
  // Parity with `start`/`prioritize`/`depends`: a worker gets the same answer to "why did the
  // router pick THIS?" — for the task this page is actually about.
  const why = await explainPick(db, task.id);
  if (why) console.log(explainPickLine(why));
  // Durable per-AC progress — the running tally the `ac` page maintains mid-work. A resumed worker
  // needs to know exactly which ACs are already verified and which still need work, without having
  // to re-read the complete gate or reconstruct the history. Compact: one line, no duplication of
  // the numbered AC list above. Shown only when there is at least one persisted check (otherwise
  // the task is either not yet verified or the checks were cleared on reopen — both of which leave
  // zero to report, and adding noise around a number that is always "0/N verified" obscures it).
  if (task.ac_checks && task.ac_checks.length > 0) {
    const criteria = taskCriteria(task);
    const verified = new Set(task.ac_checks.map(e => e.ac));
    const open = criteria.map((_, i) => i + 1).filter(n => !verified.has(n));
    console.log(
      `Per-AC progress: ${verified.size}/${criteria.length} with a proof` +
        (open.length
          ? ` — still open: ${open.join(', ')}`
          : ' — all proven, the validator marks them verified') +
        ' ({"page":"ac"} to record/void)',
    );
  }

  const context = await loadRecursiveContext(db, task.id);
  for (const line of ancestryLines(context)) console.log(line);

  const children = contextChildren(await getChildren(db, task.id));
  const states = await effectiveStatesFor(db, children);
  if (children.length > 0) {
    console.log(`Subtasks: ${children.length}`);
    for (const c of children) console.log(taskRowFrom(c, states));
  }

  const msgs = await getMessagesForTask(db, task.id);
  if (msgs.length > 0) console.log(linkedMessages(msgs, state.allMessages === true));
  const workQ = questionsBlock(task);
  if (workQ) console.log(workQ);

  if (task.template) {
    const partsCount = (JSON.parse(task.template) as PartDraft[]).length;
    console.log(
      `Batch template: ${partsCount} part(s) — add targets: {"page":"batch","task":"${sid}"}`,
    );
  }

  console.log('');
  // A closed task's page is a READ of finished work, so it must not end with the live completion
  // prompt: a [done] page that still says "Done working it?" reads as open and selected, which
  // cost a previous triage run a full investigation cycle (shared context bu42axnexpj27tyrscu9).
  if ((CLOSED_STATES as readonly TaskState[]).includes(task.state)) {
    console.log(
      `Already [${task.state}] — nothing to complete here; this page only reads finished work. ` +
        `Reopen it with {"page":"state","task":"${sid}","to":"open"} if it is not actually done.`,
    );
  } else {
    console.log(
      `Done working it? {"page":"complete","task":"${sid}","evidence":"...","check":"<shell cmd, exit 0 = done>"} — "page":"work" only displays, it never changes state.`,
    );
  }
  console.log(
    'Reply to user → {"page":"note","ask":"<what they asked>","answer":"<the reply>"} (their Answers tab) · ' +
      `decision for them → {"page":"question","task":"${sid}","ask":"<decision, options, context>","verify":"<what an answer unblocks>","summary":"<~10 words>"} (their Questions tab) · ` +
      '{"page":"enrich"} is context for agents — the user never reads it.',
  );
  console.log('{"help":"ops"} = available pages · {"help":"contract"} = rules');
  return 0;
}

/**
 * `{"page":"work","task":"<id>"}` — the brief for THAT task, whichever task is active.
 *
 * The id used to be dropped on the floor: `work` had no handler, so it fell through to the router,
 * which always rendered `activeTask`. Every worker dispatched to open a specific task therefore
 * read the wrong brief (same bug class as the verify-clobber state-spread). A bare `{"page":"work"}`
 * still means "resume whatever is active" and stays with the router.
 */
async function runWork(db: Surreal, state: StepState): Promise<number> {
  const lane = state.role ? { role: state.role } : {};
  if (state.task === undefined) return runRouter(db, state);
  const { task, error } = await resolveTask(db, state.task);
  if (!task)
    return promptError(
      { page: 'work', ...lane },
      error ?? `task "${state.task}" not found.`,
      'Check short id. Omit "task" to resume in-progress one.',
      '{"help":"ops"} = available pages.',
    );
  return renderWorkPage(db, task, state, lane);
}

/**
 * No page, no intent: route to whatever the system needs next, in priority order.
 *
 * Triage runs in PARALLEL with execution, so a worker declares which pool it drains and the
 * router serves only that lane: `"role":"triage"` gets messages (triage + fulfillment) and is
 * NEVER offered a task; `"role":"task"` gets tasks and is never held back by the message queue.
 * The role rides in every STEP echo, so a worker keeps its lane without any session state.
 * No role = the original serial contract for a single worker: messages before task work.
 *
 * `inFlightReport` is how the write log learns which page this really ran — see `withWriteLog`.
 * Only the claim-on-read branch fills it, because only that branch dispatches to another page's
 * write; every render below leaves it alone. It is read from module scope rather than taken as a
 * parameter so that the page handlers which tail-call this function report too.
 */
async function runRouter(db: Surreal, state: StepState): Promise<number> {
  // Before ANY pool is read: the router is the widest of the work-handing doors (messages,
  // fulfillment, the next leaf — and with `"role":"task"` it CLAIMS one), so the validate lane is
  // turned around here rather than at each branch.
  const stop = validateLaneStop('');
  if (stop !== null) return stop;
  // USER REPORT (msg i0oeepcyyew4ej7pw2ku): a triage worker's bare '{}' served an orphaned task.
  // The spawn env names the lane, so a payload without "role" still stays in it.
  const role = state.role ?? (harnessRole() === 'triage' ? 'triage' : undefined);
  const lane = role ? { role } : {};
  if (role !== 'task') {
    await requeueUntaskedMessages(db);
    const unprocessed = await listUnprocessedMessages(db);
    if (unprocessed.length > 0) {
      // Carry the recorded board so a resumed triage sees where it got to instead of the
      // "ACs first" prompt — re-stating a board that is already on record is exactly the
      // retyping this field exists to end.
      await renderTriagePage(db, unprocessed[0], {
        role,
        acs: unprocessed[0].acs,
        probe: state.probe,
      });
      return 0;
    }
  }
  if (role === 'triage') {
    // Fulfillment is message work too — the triage lane owns it end to end.
    const readyForTriage = await fulfillmentReady(db);
    if (readyForTriage.length > 0) {
      await renderFulfillmentPage(db, readyForTriage[0]);
      return 0;
    }
    console.log(stepLine(lane));
    console.log('');
    console.log('Triage clear — no unprocessed messages, nothing awaiting fulfillment.');
    console.log('Task work belongs to task worker; this lane is done until message lands.');
    printObstaclePrompt();
    return 0;
  }
  const active = await resumableTask(db);
  if (active && !hasOpenQuestion(active)) {
    return renderWorkPage(db, active, state, lane);
  }
  await ensureParallelResearch(db, stepProjectRoot());
  const next = await nextLeaf(db);
  if (next) {
    const sid = shortId(next.id);
    // A worker must never be working without an in_progress task. Recommending one takes a second
    // call the worker may simply not make — it reads the pick page and starts building — so the
    // TASK lane starts it here, through `runStart` (same gates: verify, questions, quality review;
    // same notification). Only with nothing in-progress: an active task means one-at-a-time
    // applies and the page below offers `interrupt` instead. The role-less lane keeps recommending
    // — that is the parent's `step '{}'` probe, which runs on every turn end and must not mutate.
    // `verify` is dropped, deliberately. The caller never named a task here, so any verify it
    // carries was written for some OTHER task (or rode in on a payload that degraded to the
    // router) — spreading it onto the router's own pick is how one task's done-when ended up
    // copied verbatim onto an unrelated one (task qrxr2f3rbdc4ve1p943i). A field only ever
    // reaches the task its sender named; to rewrite a done-when, use `revise`.
    //
    // CLAIM-ON-READ: this branch mutates. Send `"role":"task"` with no task AT MOST ONCE per
    // intended dispatch — never as a read-only probe or a double-check, or you claim a task with
    // no worker behind it (task dujyybbdtdfysb6ph4pz had to be reverted by hand). A probe that
    // must not mutate adds `"probe":true` — and that is the ONLY way to read the router without
    // claiming: `"role":"triage"` and a role-less `{}` were named here as the safe alternatives,
    // and they are not, because the triage page they land on checks the queue head out.
    if (role === 'task' && state.probe !== true && !(await activeTask(db))) {
      const { verify: _unaddressed, ...forwarded } = state;
      if (inFlightReport) {
        inFlightReport.page = 'start';
        inFlightReport.target = sid;
      }
      return await runStart(db, { ...forwarded, task: sid });
    }
    console.log(stepLine({ page: 'start', task: sid, ...lane }));
    console.log('');
    const pickChildren = contextChildren(await getChildren(db, next.id));
    const pickStates = await effectiveStatesFor(db, [next, ...pickChildren]);
    console.log(`Pick: ${taskRowFrom(next, pickStates)}`);
    if (next.verify) console.log(`  verify: ${next.verify}`);
    const startQ = questionsBlock(next);
    if (startQ) console.log(startQ);

    const context = await loadRecursiveContext(db, next.id);
    for (const line of ancestryLines(context)) console.log(line);

    // Children + messages for recommended task
    if (pickChildren.length > 0) {
      console.log(`Subtasks: ${pickChildren.length}`);
      for (const c of pickChildren) console.log(taskRowFrom(c, pickStates));
    }
    const msgs = await getMessagesForTask(db, next.id);
    if (msgs.length > 0) console.log(linkedMessages(msgs, state.allMessages === true));

    console.log('');
    const active = await activeTask(db);
    if (active) {
      console.log(
        'Start: send STEP JSON as-is. Prioritize another: {"page":"interrupt","task":"<id>"}',
      );
    } else {
      console.log('Start: send STEP JSON as-is. Other: {"page":"start","task":"<id>"}');
    }
    console.log('Capture: {"page":"capture","ask":"...","verify":"...","summary":"..."}');
    return 0;
  }
  if (role !== 'task') {
    const ready = await fulfillmentReady(db);
    if (ready.length > 0) {
      await renderFulfillmentPage(db, ready[0]);
      return 0;
    }
  }
  const c = await counts(db);

  if (c.open > 0) {
    // The task this branch offers must be open in the SAME sense that gated the branch: EFFECTIVE
    // state. A raw `WHERE state = "open" LIMIT 1` could hand back a parent waiting on its own
    // subtasks (or a blocked/question-parked row), which `c.open` no longer counts — the branch and
    // its pick would then disagree about what "open" means.
    const [rows] = await db.query<[TaskRecord[]]>(
      `SELECT * OMIT embedding FROM task WHERE state IN ${LIVE_STATES} ORDER BY created_at, id`,
    );
    const candidates = rows ?? [];
    const states = await effectiveStatesFor(db, candidates);
    const openTask = candidates.find(t => states.get(t.id.toString()) === 'open');
    if (openTask) {
      const sid = shortId(openTask.id);
      console.log(stepLine({ page: 'start', task: sid, ...lane }));
      console.log('');
      console.log(`Open: ${taskRowFrom(openTask, states)}`);
      if (openTask.verify) console.log(`  verify: ${openTask.verify}`);
      const openQ = questionsBlock(openTask);
      if (openQ) console.log(openQ);

      const context = await loadRecursiveContext(db, openTask.id);
      for (const line of ancestryLines(context)) console.log(line);

      const children = contextChildren(await getChildren(db, openTask.id));
      if (children.length > 0) {
        console.log(`Subtasks: ${children.length}`);
        for (const c of children) console.log(taskRowFrom(c, states));
      }
      const msgs = await getMessagesForTask(db, openTask.id);
      if (msgs.length > 0) console.log(linkedMessages(msgs, state.allMessages === true));

      console.log('');
      console.log(`Start: send STEP JSON as-is or {"page":"start","task":"${sid}"}`);
      return 0;
    }
  }

  if (role === 'task') {
    // The task lane is drained; whatever is left in the message queue is the triage worker's,
    // so this is NOT all-clear for the tracker and must not trigger the takeover probe.
    console.log(stepLine(lane));
    console.log('');
    console.log('Task pool clear — no actionable open tasks.');
    console.log('Any remaining messages belong to triage worker; this lane is done.');
    printObstaclePrompt();
    return 0;
  }
  routedAllClear = true;
  console.log(stepLine({ page: 'all-clear' }));
  console.log('');
  console.log('All clear — no unprocessed, no actionable open tasks.');
  console.log('Before stopping: give user final summary of work completed this session.');
  // "All clear" is about what is DISPATCHABLE, and was read as "the tracker is empty" — so name
  // the pool that is still not done next to it. `open` itself is unchanged: it is what gated the
  // branch above, and every stop gate branches on the same field.
  if (c.remaining > 0) {
    console.log(
      `Not done: ${c.remaining} task(s) — ${c.open} open · ${c.active} in-progress · ` +
        `${c.blocked} blocked · ${c.parked} parked on question · ${c.feedback} feedback.`,
    );
  }
  if (c.questions > 0) {
    console.log(
      `Questions: ${c.questions} — ask EVERY one of them before doing any other work: back-to-back AskUserQuestion calls of at most 4 questions each (tool's per-call cap), issued one after another with NO work in between, until ZERO questions remain parked — do not act on any answer until queue is empty. USER answers genuine PREFERENCE, or call about their own machine, product or priorities. Any of these that recorded evidence or code ALREADY determines, settle yourself instead of asking: {"page":"question","task":"<id>","question":"<qid>","settled":"...","evidence":"..."}:`,
    );
    const openQuestions = await listOpenQuestions(db);
    for (const { task, question } of openQuestions) {
      // The question's id, never its position: this list is filtered to the unanswered.
      console.log(
        `  ${shortId(task.id)} [${question.id}] ${question.ask}${question.verify ? `  (verify: ${question.verify})` : ''}`,
      );
      console.log(`      task: ${orderText(task)}`);
    }
    console.log(
      'Make each AskUserQuestion entry answerable by someone who never worked on this project:',
    );
    console.log(
      '  task title, what is known/decided, concrete options, and why their call matters — in plain language.',
    );
    console.log(
      'For each answer, record it: {"page":"answer","task":"<id>","question":"<the [qid] shown above>","answer":"<their words>"}.',
    );
  }
  if (c.feedback > 0) console.log(`Feedback: ${c.feedback} — answer or action needed.`);
  // Mechanism B surfaces HERE, at the actual end of a session's actionable work — never blocking
  // (all-clear renders regardless), never gating anything: just listed once and marked reported.
  const unreportedNotes = await listUnreportedAnsweredNotes(db);
  if (unreportedNotes.length > 0) {
    console.log('');
    console.log('Answered while working (report ONCE, then reads as done next time):');
    for (const n of unreportedNotes)
      console.log(`  [${shortId(n.id)}] ${n.ask}\n      → ${n.answer}`);
    await markNotesReported(
      db,
      unreportedNotes.map(n => n.id),
    );
  }
  if (c.questions > 0 || c.feedback > 0 || c.done > 0) {
    console.log('');
    console.log('Summary: guide report');
  }
  return 0;
}

// ─── help (agent self-service) ────────────────────────────────────────────────

const HELP_TOPICS: Record<string, string> = {
  'mcp':
    'EXTERNAL SERVICES (mail, calendar, docs, trackers — whatever MCP servers accounts connect).\n' +
    'You have no MCP tools: separate agents hold them, each answers in fresh context.\n' +
    'Not tracker page — own command: guide mcp \'{"ask":"<what you need>"}\' (or guide mcp - <<\'JSON\'\n' +
    'for prose with apostrophes). Ask like to colleague who knows nothing of your task: exact\n' +
    'thing, what to return (ids, links, fields). It reads only request. Answer = result only, or\n' +
    '"FAILED: <reason>" (exit 1).\n' +
    'Brief lists services, each with purpose. {"about":"<name>"} = its tools, each with what it\n' +
    'does — when brief is not enough. "service":"<name>" sends it only to accounts that\n' +
    'have it; "via":"<account>" picks one; which account has what is harness\'s business. Out-of-tokens\n' +
    'account skipped, next tried. None can answer → FAILED line says when soonest is back (or\n' +
    'that user must sign in; user is told) and gives exact defer call.\n' +
    'Task blocked without it: fill that call\'s "next", send it, return. Never sleep or retry in\n' +
    'loop: {"help":"defer"}.\n' +
    'READ-ONLY by default. Change something (send, create, edit) = add "write":true, and only when\n' +
    'task asks for that change. {"list":true} = accounts, services, holds now.\n' +
    "Request and answer go to your task's work log.",

  'entry':
    "ROUTER — what bare `step '{}'` reaches, and page every response's STEP line\n" +
    'falls back to. It picks lane for you: unprocessed message routes to triage, otherwise\n' +
    'in-progress or next dispatchable task is rendered, otherwise "all clear". Fields:\n' +
    '"role":"task"|"triage" pins lane, "allMessages":true prints every linked message instead\n' +
    'of recent ones, "probe":true looks WITHOUT claiming (no message is marked started).\n' +
    'Payloads are ONE JSON object per call, single-quoted for shell: step \'{"page":"start",\n' +
    '"task":"<short-id>"}\'. Backticks and apostrophes inside it are mangled by shell before\n' +
    "tracker sees them — send those on stdin, where no quoting applies: guide step - <<'JSON'\n" +
    'then object, then JSON on its own line (or guide step - < payload.json). Empty stdin\n' +
    'is refused, never routed, so page in answer means payload was really read.',

  'all-clear':
    "Not page you send — router's own echo when nothing is dispatchable and nothing is\n" +
    'unprocessed. It prints what is still NOT done (open · in-progress · blocked · parked ·\n' +
    'feedback) so "all clear" is never read as "tracker is empty". Sending it is accepted and\n' +
    'behaves as {"page":"entry"} — see {"help":"entry"}.',

  'triage':
    'Process unprocessed messages one at a time, oldest first. Extract every Acceptance\n' +
    'Criterion (AC) message implies — each independently verifiable outcome — then resolve\n' +
    'EVERY AC, one triage call each: new task\n' +
    '({"page":"triage","message":"<id>","ac":<N>,"triage":"extract","ask":...,"verify":...,"summary":...,"confirm":true})\n' +
    'or link to existing one ({"page":"triage","message":"<id>","ac":<N>,"triage":"link","tasks":["<id>"]}).\n' +
    'Register the message\'s "acs" first. "done" finishes message only once all ACs are resolved.\n' +
    'ZERO WORK: {"acs":[],"no_work":true} — only after reading previous message and its linked\n' +
    'tasks.\n' +
    'STANDING RULE ("all testing must be black-box only"): add "rule": {"tags","text","rule"} to any\n' +
    'triage call; it is filed into topic index. Reuse index tags, else coin one per\n' +
    '{"help":"topic"}; several tags when rule governs several subjects. Text opens with short\n' +
    'declarative title line; inner "rule" = the one line briefs print. Several rules: "rule": [{"tags","text","rule"}, ...], all-or-nothing.\n' +
    'Message from Harness Guidance tab IS guidance: split it into entries yourself, as its page says.\n' +
    'REQUEST EXPECTS WORK DONE, NOT RESEARCH. Each AC names outcome USER will see ("Harness\n' +
    'shows topic rules and lets me add one"), never step toward it ("compare X with Y", "decide\n' +
    'whether…", "fix or file"). Needed research is FILED AS TASK (extract it, child of work it\n' +
    "serves), never written as message's criteria.\n" +
    'Message with criteria but no linked task is NOT triaged: tracker returns it to this queue,\n' +
    'with reason. Only zero-work verdict keeps it out.\n' +
    'acs[] is ONLY for demands task is VERIFIED against. Dev-server note, background info,\n' +
    'investigation finding ("turns out X was already fixed") is NOT AC, even beside real one —\n' +
    'it goes on task as context ({"page":"enrich"}) or finding ({"page":"discovery"}). Split:\n' +
    '{"help":"contract"}.\n' +
    'Before finishing create/enrich, place it among open work: {"page":"prioritize"} ranks it\n' +
    'ahead of or behind specific tasks; {"page":"depends"} declares hard wait when it must never\n' +
    'run before another lands.\n' +
    'MERGE-THEN-SPLIT, by default: AC whose OPEN tasks share its topic but do not fully overlap\n' +
    '(one says "enrichment updates tags", another "enrichment updates embedding") → merge/group\n' +
    "them first, keeping each task's own context and ACs, then split group into grouped,\n" +
    'sequenced subtasks. Detail: {"help":"contract-merge"}.\n' +
    "MESSAGE PIN that is NOT head is ANSWERED, not refused: you get its body, head's id and ONE\n" +
    'recording exit — {"page":"triage","message":"<id>","covered_by":"<msg-or-task-id>"} — for\n' +
    'when it repeats earlier message or ask existing task carries. That links and disposes named\n' +
    'message; never opens it, never touches head. Anything else on non-head message: report, end\n' +
    'turn — never re-send payload against head; that message went to another worker. Refusal\n' +
    'saying ALREADY PROCESSED means your work LANDED, not that it failed: read what it landed on\n' +
    'with {"page":"chain","message":"<id>"}.\n' +
    'READ-ONLY CHECK: {"role":"triage","page":"triage","probe":true} lists queue without waiting\n' +
    'or checking head out — "probe":true suppresses only write on path. Use it when brief forbids\n' +
    'bounded wait.\n' +
    'EPISTEMIC STATUS: label KIND of every claim written into task — restatement strips\n' +
    'provenance. OBSERVED: say HOW (command run, file+lines, URL); only what was executed and\n' +
    'seen. HYPOTHESIS: causal story; executor RE-DERIVES it from fresh run. LOWER BOUND: date\n' +
    'every count and list, name KINDS searched, executor re-runs it — grep = floor, not inventory.\n' +
    'RECEIVED CLAIM, NEGATIVE CLAIM: {"help":"evidence"} · named traps: {"help":"traps"}.',

  'extract':
    'Create new task for ONE AC. Fields: "ask" (one sentence, user\'s words), "verify"\n' +
    '(done-when: NAME exact target artifact + evidence — story id/URL/file+command),\n' +
    '"summary" (~10 words). Optional: "type" ("task"|"feedback"), "tags" (["tag-a"]),\n' +
    '"constraints". Then "confirm": true.\n' +
    '"files": EVERY file you read in code to understand problem, root-relative. Later start asks\n' +
    'worker to re-check premise when one of them changed after triage — list them all.\n' +
    '"folder": AC belongs to ANOTHER project folder. Folder with tracker: task and AC go there\n' +
    '(one message copy per folder), AC here reads transferred. No tracker: task stays here, noted.\n' +
    'No work implied? Skip task, claim zero-work at triage\n' +
    '({"acs":[],"no_work":true}).\n' +
    'Every prose field renders as MARKDOWN for human reader — format, plain language, one\n' +
    'checkable statement per AC: {"help":"writing"}.\n' +
    '"confirm":true is NOT always last step: if LIVE task already contracts to this exact AC, it\n' +
    'is reprinted and NOTHING is written — merge is judgement about task identity, never taken\n' +
    'for you. Answer "duplicateAction":"merge" + "duplicateTarget":"<short-id>" to fold into\n' +
    'it, or "duplicateAction":"create" to extract anyway. Merging resolves ONLY that one AC;\n' +
    'message stays in queue.\n' +
    'AC must be verifiable demand, not context or finding — those go onto task via\n' +
    '{"page":"enrich"} / {"page":"discovery"} once it exists, never into acs[] (split:\n' +
    '{"help":"contract"}).\n' +
    '"type":"feedback" is still WORK USER needs from Claude — real decision or investigation,\n' +
    'not merely question. Needs real "verify", closes only via {"page":"complete"} with passing\n' +
    'check, same as "task". Reverse case — USER asked Claude something Claude simply answers and\n' +
    'reports once at end, gating no task — is {"page":"note"}, never "type":"feedback".\n' +
    'UNCLEAR? Create task ANYWAY, then attach question(s) — never stall for lack of task to hang\n' +
    'question on:\n' +
    '{"page":"question","task":"<the id extract just printed>","ask":"<one sentence>",\n' +
    '"verify":"<done-when>","summary":"<~10 words>"}. Task may carry several questions; each\n' +
    "unresolved one keeps it non-actionable; answers join task's context. Attach only what is\n" +
    "genuinely USER's \u2014 preference, or call about their own machine, product or priorities.\n" +
    'Anything recorded evidence or code already determines is settled by worker\n' +
    '({"help":"question"}), never parked.\n' +
    'EPISTEMIC STATUS: label KIND of every claim written into task — restatement strips\n' +
    'provenance. OBSERVED: say HOW (command run, file+lines, URL); only what was executed and\n' +
    'seen. HYPOTHESIS: causal story; executor RE-DERIVES it from fresh run. LOWER BOUND: date\n' +
    'every count and list, name KINDS searched, executor re-runs it — grep = floor, not inventory.\n' +
    'RECEIVED CLAIM, NEGATIVE CLAIM: {"help":"evidence"} · named traps: {"help":"traps"}.',

  'link': 'Link existing task(s) to cover one AC. "tasks": ["<short-id>", ...]. All-or-nothing.',

  // Every enum-valued field this topic NAMES lists its values inline: naming `type` and stopping
  // is what made "type":"bug" — the obvious word for a defect, and one this tracker's own task
  // bodies use constantly — look composable, costing a full round trip on an otherwise correct
  // payload. The rejection already names the enum; the help is what is read BEFORE the payload.
  'no-work': 'Spelling of {"page":"triage"} that files zero-work claim — see {"help":"triage"}.',

  'capture':
    'Create task without triggering message — discovery-grade ask. Same fields as extract\n' +
    '("ask", "verify", "summary", optional "type" ("task"|"feedback" — those two values only,\n' +
    'nothing else is accepted; bug/defect is "task"), "tags" (["tag-a"]), "constraints").\n' +
    "Use when you spot work that user didn't directly ask for, or when splitting large task.\n" +
    'AC = ONLY what task is VERIFIED against. Background, how-to-run note (dev server, port),\n' +
    'finding = task NOTE: "ask" body or {"page":"enrich"} — never AC.\n' +
    'FOLLOW-UP WORK for task you are on? Add "followUpOf":"<that task id>": new task is\n' +
    'its subtask (root when that task is already done), linked to every message it carries, so\n' +
    "each message's fulfillment board lists it and waits for it. Complete your own task with\n" +
    '"subtreeOwned": false so the follow-up does not hold it up. Leave "followUpOf" off only\n' +
    'for work unrelated to those messages — or park it ({"page":"park"}) when it is finding\n' +
    'for user to approve rather than work to file. In task run, capture without "followUpOf"\n' +
    'files as FINDING of task you run on, never at root.\n' +
    'Prose is rendered as markdown for human reader, same as extract: {"help":"writing"}.\n' +
    '"confirm":true is NOT always last step: if duplicate check surfaces candidate,\n' +
    'payload carrying only "confirm":true is not honoured — candidates are reprinted and\n' +
    'NOTHING is created. Add "duplicateAction":"create" (or "merge"/"link" with\n' +
    '"duplicateTarget", or "ignoreDuplicates":true / "checkDuplicates":false to skip check)\n' +
    'to get through. Re-sending same payload unchanged will never get through that gate.\n' +
    'It is safe, though: capture IS idempotent on exact re-send — identical\n' +
    '"ask"+"verify"+"summary" lands on row that already exists and creates nothing. Read\n' +
    '"✓ filed <id>" receipt on LAST line either way to see which task you have.\n' +
    'Capture only FILES: it never starts task, whatever "role" it carries.\n' +
    'It files NEW ROOT task, so it is NOT how you record decision on task you are\n' +
    'closing — duplicate check flags that very task and every branch either mints fresh\n' +
    'OPEN "nothing to build" task or folds decision into task about to close. Use\n' +
    '{"page":"discovery"} for durable shared-context row and {"page":"enrich"} for\n' +
    'same prose on task.',

  'start':
    'Mark task as in-progress. Recommended next leaf is default; specify "task":\n' +
    '"<short-id>" for any other. No verify? You must supply one — no plan, no build.\n' +
    'ONE TASK, ONE SUBAGENT, ONE AT TIME: started task is executed by fresh subagent,\n' +
    'never in this thread — main thread only drives step protocol and records what\n' +
    'subagent reports. Starting second task while one is in-progress is refused; finish it or\n' +
    '{"page":"interrupt"} to set it aside.\n' +
    'Advanced: pre-load context via {"page":"chain"} before starting.',

  'complete':
    'YOU, THE WORKER, CALL IT once every criterion is checked. Copy this:\n' +
    "guide step - <<'JSON'\n" +
    '{"page":"complete","task":"<id>","evidence":"New test failed before fix and passes after it.","check":"<test-cmd> src/foo.test.ts","acChecks":[{"ac":1,"checked":"<test-cmd> src/foo.test.ts","result":"3 passed, 0 failed"}]}\n' +
    'JSON\n' +
    'Finish task. Requires BOTH "evidence" (prose: what you verified, against NAMED\n' +
    'artifact, fresh after last change) AND "check" (shell command that exits 0 only\n' +
    'when truly done — guide runs it now). No passing command, no completion.\n' +
    '\n' +
    'BEFORE calling it: review each criterion against your work and decide met or not.\n' +
    'Unmet ones → do them now, or file ONE subtask for all unmet ones ({"page":"extend"});\n' +
    'too big for one go → {"page":"split"}. Never force complete over unmet criterion.\n' +
    '\n' +
    'What check may and may not be: {"help":"complete-check"}.\n' +
    'What evidence is worth anything: {"help":"complete-evidence"}.\n' +
    'What counts as verified criterion: {"help":"complete-acs"}.\n' +
    'When task cannot complete yet: {"help":"complete-gate"}.\n' +
    'Optional "userEffect": "reload: <what user sees after Reload Window>" or "none: <why\n' +
    'nothing user-visible changed>". It is stamped into verification record fulfillment\n' +
    "board quotes. Project's CLAUDE.md / AGENTS.md says when it is required.\n" +
    '\n' +
    `WHERE it runs: ${CHECK_CWD_TOKEN} — PROJECT ROOT, not task's app directory. Path or\n` +
    'runner that only resolves inside app fails here for reason that reads like bad\n' +
    'path; prefix absolute `cd <dir> && ` when check needs one. It may run in copy of\n' +
    'tree that has NO build output (`dist/`) and nothing gitignored: check that runs\n' +
    'built bundle must name real tree by absolute path.\n' +
    'Slow check? No time cap: check runs until it ends, is judged stuck, or user stops\n' +
    'it. Never narrow check to fit clock — that verifies less than you meant.\n' +
    `${longCheckWait("guide step - <<'JSON'")}\n` +
    'Suite too slow to wait on is NOT reason to check less. Or run it YOURSELF,\n' +
    'off clock, keep log, and let check judge log in milliseconds, with\n' +
    "log judge project's CLAUDE.md / AGENTS.md names. That route is only worth anything if\n" +
    'judge refuses two logs that would otherwise pass for whole green run: one that\n' +
    'any source file is NEWER than (tree moved after run, so log describes\n' +
    'something else), and one covering fewer files than suite has (quiet narrowing).\n' +
    'No such judge? Then check runs suite. Name log in your "evidence" too.',

  'complete-check':
    'YOU, THE WORKER, CALL IT with check that inspects change. Copy this:\n' +
    "guide step - <<'JSON'\n" +
    '{"page":"complete","task":"<id>","evidence":"foo.ts handles empty input; its test passes.","check":"grep -q emptyInput src/foo.ts && <test-cmd> src/foo.test.ts"}\n' +
    'JSON\n' +
    'WHAT CHECK MUST DO. It is shell command that exits 0 only when truly done. Check\n' +
    'that REFERENCES NOTHING is rejected — "true", "echo done", "# all tests pass",\n' +
    '": verified", "true; true": every branch trivial means nothing was inspected. One branch\n' +
    'that reads file, runs test or greps change is enough.\n' +
    "Check that ENDS in test runner must let runner's summary through, and is refused\n" +
    'if it exits 0 without one — that is shape of run that never happened. Some runners\n' +
    "need tty and this check has none, so run tests way project's CLAUDE.md /\n" +
    'AGENTS.md says.\n' +
    "Check runs at PROJECT ROOT, never in task's app directory — path or\n" +
    'runner that only resolves inside app fails for reason that reads like bad path,\n' +
    'so prefix absolute `cd <dir> && ` when check needs one ({"help":"complete"} for\n' +
    'where it runs and budget).',

  'complete-evidence':
    'YOU, THE WORKER, CALL IT with evidence that names artifact and test. Copy this:\n' +
    "guide step - <<'JSON'\n" +
    '{"page":"complete","task":"<id>","evidence":"src/foo.test.ts reproduced crash (1 failed), then passed after fix (4 passed).","check":"<test-cmd> src/foo.test.ts"}\n' +
    'JSON\n' +
    'WHAT EVIDENCE IS WORTH ANYTHING. "evidence" is prose: what you verified, against\n' +
    'NAMED artifact, fresh after last change. Fix nothing failed for proves nothing:\n' +
    'BUG is fixed test-first — test that reproduces it is written FIRST and seen\n' +
    'failing before fix, and evidence names that test. When check judged\n' +
    'captured log (see {"help":"complete"}), name that log in your "evidence" too.',

  'complete-acs':
    'YOU, THE WORKER, CALL IT with one acChecks entry per criterion. Copy this:\n' +
    "guide step - <<'JSON'\n" +
    '{"page":"complete","task":"<id>","evidence":"Both criteria checked after last edit.","check":"<test-cmd> src/foo.test.ts","acChecks":[{"ac":1,"checked":"<test-cmd> src/foo.test.ts","result":"4 passed, 0 failed","reachedFrom":"src/cli.ts:40 export command → runExport() in src/foo.ts"},{"ac":2,"checked":"grep -q -- --x docs/cli.md","result":"exit 0, line 12 names --x","exception":2,"reachedFrom":"README.md:30 links docs/cli.md, where readers look up --x"}]}\n' +
    'JSON\n' +
    "WHAT COUNTS AS VERIFIED CRITERION. ACs are task's CONTRACT, not context, and none\n" +
    'of them may be assumed. Every criterion is verified INDIVIDUALLY: go check it, then\n' +
    'record what you actually ran/read and what it showed —\n' +
    '"acChecks": [{"ac":1,"checked":"<command run / file+lines read>","result":"<what it showed>"}],\n' +
    'one entry per criterion. Bulk confirmation ("acDecisions": [1,2,3]) is REJECTED:\n' +
    'index says nothing about what was checked. Task with NO acs still has one criterion —\n' +
    'its done-when.\n' +
    'EACH CRITERION NEEDS ITS OWN PROOF, AND PROOF IS A RUN: test, build, script or\n' +
    'measurement that can fail, named as that entry\'s "checked" and chained into "check".\n' +
    'One proven criterion never carries another. Read stands only as named exception on\n' +
    'its entry — "exception":2 fact on disk the work did not write (read that fails when\n' +
    'false), "exception":4 red step of test-first read from fix commit\'s parent,\n' +
    '"exception":5 removal shown by negated read; "exception":1 when no command can exist\n' +
    '(look, wording, audit) — validator judges it or asks user. File you wrote is never\n' +
    'proof; green test may encode the bug; story with no assertions shows presence only.\n' +
    'Validator verdict holds to same rule: reads only as exception 2, 4 or 5, own\n' +
    'judgement ("judged") only where no command can exist.\n' +
    'REACHED, NOT STRANDED: every entry also says where the user meets the delivered\n' +
    'thing — "reachedFrom": something openable (path, URL, `command`, page) → how it gets\n' +
    'to the new work. Code: entry point the product runs → call path. Doc: where readers\n' +
    'find it. Finding or decision: where it is recorded and applied. Work only its own\n' +
    'tests reach is not done, so an entry naming only test files is refused. Nothing\n' +
    'reaches it by nature (a removal, the tests themselves)? "noEntryPoint":"<why>".\n' +
    'VALIDATOR TRIES TO PROVE IT NOT DONE, for any deliverable (code, doc, research,\n' +
    'decision): each criterion it answers itself also carries "accepted":"<what it did to\n' +
    'catch it not done → what it saw>" and "acceptedBy": "run" (used the delivered thing\n' +
    'itself, the way the user will — best), "spec" (test specifying asked behaviour, mocks\n' +
    'only at outer boundaries, only where folder has tests; a test file is never "run"),\n' +
    '"looked", or "user" (answered "confirmAcs" question); below "run" add\n' +
    '"acceptedWhyNot":"<why>". Verdict carries "request":"<what was asked → what delivery\n' +
    'does for it>". Criteria a validated subtask carries are not re-accepted.\n' +
    'BRANCH task (one with subtasks) is asked only about criteria its subtasks do not\n' +
    'cover: page prints parent ACs and subtask ACs side by side, and YOU make\n' +
    'coverage call — "acCoverage": [{"ac":N,"subtask":"<subtask short-id>"}] for each\n' +
    'criterion finished subtask already verified; everything else you verify here.\n' +
    'Validator of that task inherits coverage only from subtask its OWN validator passed;\n' +
    'criterion carried by builder-only subtask, validator checks itself.',

  'complete-gate':
    'WHEN TASK CANNOT COMPLETE YET. If criterion is NOT fulfilled, do not force it\n' +
    'through and do not leave it to guesswork — spawn subtasks to fulfill it first:\n' +
    '{"page":"split","task":"<short-id>"} or {"page":"extend","task":"<short-id>"} — BOTH add\n' +
    'subtasks to this task, and task with subtasks cannot complete while any child is not\n' +
    'done (split is all-or-nothing), so neither is where OUT-OF-SCOPE finding goes: that\n' +
    'is {"page":"capture", ..., "confirm": true}, which files at root in one call and leaves\n' +
    'this task completable.\n' +
    'ONE exception, and you must declare it: SURVEY/PLAN task whose done-when is that\n' +
    'plan EXISTS (census, decision, set of filed follow-ups) and whose children are\n' +
    'work it does NOT perform. Re-send with "subtreeOwned": false. It lifts only parent\n' +
    'gate: you still verify EVERY criterion yourself, "acCoverage" is refused (nothing\n' +
    'unfinished can carry verification), and stamp records declaration plus\n' +
    "subtasks left open. If any criterion is really subtask's outcome, this is\n" +
    'UMBRELLA — finish subtasks instead.\n' +
    'If new ACs/context landed on this task WHILE it was in-progress ("PENDING REVIEW"\n' +
    'banner), re-read it — {"page":"work"} or {"page":"start"} — then add\n' +
    '"acknowledgeReview": true once reconciled; complete refuses "done" until that flag is\n' +
    'cleared.\n' +
    'User end rules ("USER RULES, TASK END")? First progress log of a run prints them; no progress log yet → first complete prints them and stops; do them, re-send.',

  'fulfillment':
    'YOU, THE WORKER, CALL IT once every linked task is done. Copy this — first read board, then verdict:\n' +
    'guide step \'{"page":"fulfillment","message":"<msg id>","probe":true}\'\n' +
    "guide step - <<'JSON'\n" +
    '{"page":"fulfillment","message":"<msg id>","fulfilled":true,"acVerdicts":[{"ac":1,"task":"<linked task>"}]}\n' +
    'JSON\n' +
    'Confirm message is addressed. When all linked tasks are done, this page surfaces\n' +
    'original message, its triage AC board, and — per AC — linked task that covers it with\n' +
    'that task\'s own recorded "Criteria verified" checks. Verdict is PER AC, never one flag\n' +
    'for whole ask: "fulfilled": true, "acVerdicts": [{"ac":1,"task":"<linked task>"}, ...],\n' +
    'one entry per criterion. Criterion no finished task delivers is not verdict, it is\n' +
    'gap: "fulfilled": false with "gaps" tasks. Message left with NO live linked task has\n' +
    'nothing recorded to read, so its true verdict takes "confirm": true instead.\n' +
    'Either verdict may carry "reason": "<why>" — judgement as whole, not one criterion,\n' +
    'stored on message and printed back on board. Say it whenever AC was judged met in\n' +
    'SUBSTANCE rather than by its literal wording, so green is auditable instead of reading\n' +
    'as clean pass. Empty is refused; omitted is fine when per-AC checks say it all.\n' +
    'To READ board and nothing else: "message": "<id>" with "probe": true — writes nothing,\n' +
    'routes nowhere, and refuses to carry "fulfilled" verdict.',

  'work':
    'Re-render brief for task: body, done-when, ACs, recursive context, subtasks, linked\n' +
    'messages and why it was picked. "task": "<short-id>" for specific task; omit it to resume\n' +
    'whatever is in-progress (that bare form is router). "role" narrows lane.\n' +
    'It claims nothing, but it is not inert either: it FLUSHES pending change-notice for\n' +
    'task it renders. For guaranteed-write-free read, including of done or archived task, and\n' +
    'for full note history, use {"page":"show"}.',

  'session-status':
    'Read-only exit check: is it safe to end session? No fields. Answers "safe to exit" when\n' +
    'every task is done/archived, otherwise open and in-progress counts and up to ten pending\n' +
    'rows. It decides nothing and writes nothing — {"page":"state"} is what closes task.',

  'split':
    'Decompose task into ordered subtasks (parts). Each part needs "title" and "verify"\n' +
    '(its own artifact-named done-when). All-or-nothing: every part must be complete.\n' +
    'YOU, THE WORKER, CALL IT when your task turns out to be several separate asks. Copy this:\n' +
    'guide step \'{"page":"split","task":"<id>","parts":[{"title":"Add flag","verify":"--x prints X"},{"title":"Document flag","verify":"README names --x"}]}\'\n' +
    '\n' +
    'NOTES ARE DISTRIBUTED, NOT COPIED. Splitting task that carries notes into two or more parts\n' +
    'gates once: page prints notes with their [dx……] handles and asks you to propose where\n' +
    'each one goes, as "notes": ["dx……", ...] on each part. Re-send same "parts" array with\n' +
    'that field filled in and subtasks are created carrying notes you assigned.\n' +
    'Assign note to ONE part it is genuinely about; list it on more than one part only when\n' +
    'idea is load-bearing for each of them in isolation. Goal is subtasks that are each\n' +
    'SELF-CONTAINED, not verbatim copy of whole history on every board.\n' +
    'Proposal is then judged for coverage: every original note must land on at least one part,\n' +
    'and distribution that drops one is refused by handle with nothing created. Original\n' +
    "task keeps its own notes — nothing is removed from it, so parent's history stays true.",

  'question':
    'YOU, THE WORKER, CALL IT to park decision only user can make. Copy this:\n' +
    "guide step - <<'JSON'\n" +
    '{"page":"question","task":"<id>","role":"task","ask":"Should export keep old rows? Keeping them is safe but slower; dropping them is fast but loses history.","verify":"User picks keep or drop.","summary":"Keep or drop old rows on export"}\n' +
    'JSON\n' +
    'NOT for a blocker you can remove yourself (broken repo state, hung process, missing\n' +
    'dependency, stale build, wrong config): repair it, log how to undo it, and continue.\n' +
    'Park / move / revise / settle decision USER has to make — page hinges on\n' +
    'whose call it is. Question hangs on task it is about, so it can never be\n' +
    'lost or detached from work it belongs to. Parked question makes task\n' +
    'NON-ACTIONABLE until resolved (never worked in meantime); answering it reopens\n' +
    'task for real work.\n' +
    '\n' +
    'Pick verb:\n' +
    '- WRITE ask so user who was not there understands it at glance:\n' +
    '  {"help":"question-writing"}.\n' +
    '- PARK decision — payload, what is actually theirs, when topic index\n' +
    '  answers instead: {"help":"question-park"}.\n' +
    '- ON IN-PROGRESS TASK, DECLARE YOUR LANE: {"help":"question-lane"}.\n' +
    '- MOVE question parked on wrong task: {"help":"question-move"}.\n' +
    '- SETTLE what recorded evidence or code ALREADY determines: {"help":"question-settle"}.\n' +
    '- REVISE unresolved question whose premises died: {"help":"question-revise"}.\n' +
    '- ACKNOWLEDGE when USER has read resolution: {"help":"question-acknowledge"}.\n' +
    '\n' +
    'Question is NEVER deleted; it stays readable on its task.',

  'question-writing':
    'YOU, THE WORKER, CALL IT with ask that stands alone. Copy this:\n' +
    "guide step - <<'JSON'\n" +
    '{"page":"question","task":"<id>","role":"task","ask":"Should export keep old rows? Keeping them is safe but slower; dropping them is fast but loses history.","verify":"User picks keep or drop.","summary":"Keep or drop old rows on export"}\n' +
    'JSON\n' +
    'WRITE ASK FOR READER WHO WAS NOT THERE. User who answers may never have\n' +
    'seen this project and is being interrupted mid-work, so ask must stand alone:\n' +
    '- DECISION they must make,\n' +
    '- concrete OPTIONS, with tradeoff of each in clause,\n' +
    '- motivating CONTEXT this decision needs and nothing beyond it,\n' +
    'in plain language, understandable at glance.\n' +
    'NO task ids, page names, file paths or jargon as the only context. Ask is\n' +
    'rendered as markdown — full doctrine on every prose field: {"help":"writing"}.\n' +
    '"summary" is ~10 plain words; "verify" says what answer unblocks work.',

  'question-park':
    'Park decision USER genuinely has to make:\n' +
    '{"page":"question","task":"<short-id>","ask":"<one sentence>","verify":"<done-when>","summary":"<~10 words>"}.\n' +
    'Task becomes NON-ACTIONABLE until resolved — never worked in meantime.\n' +
    'Stop gate asks USER via AskUserQuestion; their answer is recorded with\n' +
    '{"page":"answer","task":"<id>","question":"<question id>","answer":"..."} and reopens\n' +
    'task for real work. Decision can never be lost or detached from work it\n' +
    'belongs to.\n' +
    '\n' +
    'PARK ONLY WHAT IS ACTUALLY THEIRS. Before parking, check whether codebase or\n' +
    'tracker already answers it — read components, tests, docs and task bodies that\n' +
    "touch it. Park genuine PREFERENCE, or decision about user's own machine,\n" +
    'product or priorities. Do NOT park what recorded evidence or code already\n' +
    'determines: that costs interruption and freezes task for nothing.\n' +
    '\n' +
    'INDEX ANSWERS FIRST. If task carries topics ({"help":"topic"}), standing\n' +
    'context filed under them is read against your ask BEFORE user is. When entry\n' +
    'covers it, question is answered from that entry on spot — settled, recorded\n' +
    'on task, and task is NOT parked or released, so you keep it and carry on.\n' +
    'When task carries context but none of it is close enough, park is REFUSED and\n' +
    'every carried entry is printed in full, with two ways on: answer from one that\n' +
    'covers it,\n' +
    '{"page":"question","task":"<id>","ask":"<the same ask>","topicId":"<the [t......] handle>"},\n' +
    'or say context does not answer you and send it to user by adding\n' +
    '"escalate": true to same payload. Neither route asks user, so rule already\n' +
    'written down never costs interruption twice. Entry that answered you WRONGLY is\n' +
    'bug in index — fix it there ({"page":"topic","topicId":"<handle>","clear":true}),\n' +
    'or every later task is answered same way.',

  'question-lane':
    'YOU, THE WORKER, CALL IT on your own in-progress task with "role":"task". Copy this:\n' +
    "guide step - <<'JSON'\n" +
    '{"page":"question","task":"<id>","role":"task","ask":"Keep old rows on export, or drop them?","verify":"User picks keep or drop.","summary":"Keep or drop old rows on export"}\n' +
    'JSON\n' +
    'ON IN-PROGRESS TASK, DECLARE YOUR LANE: "role": "task". Parking releases task,\n' +
    'so park by anyone OTHER than worker holding it EVICTS that worker mid-run (it\n' +
    'can then neither re-start — "one task at a time" — nor edit file, since edit\n' +
    'guard needs task in-progress). Only caller that declares task lane may park on\n' +
    'in-progress task; every other caller is refused and holder is told it happened.\n' +
    'Parking your OWN decision pauses your OWN task, which is what this page is for.',

  'question-move':
    'MOVE question parked on WRONG task instead of deleting it:\n' +
    '{"page":"question","task":"<from>","question":"<question id>","move_to":"<to>"} —\n' +
    'question travels verbatim, source task becomes completable again, and\n' +
    'destination carries decision. Use this whenever unrelated parked question is\n' +
    'blocking finished task. Every verb addresses existing question BY ID, never by\n' +
    'position.',

  'question-settle':
    'SETTLE question recorded evidence or code ALREADY DETERMINES — you may do\n' +
    'this yourself, without user:\n' +
    '{"page":"question","task":"<id>","question":"<question id>","settled":"<what\n' +
    'evidence determines, one sentence>","evidence":"<the task, context row, file or\n' +
    'measurement reader can go and check>"}. Both fields are REQUIRED; settlement with\n' +
    'no evidence is REFUSED, same way shared-context row is never retired into thin\n' +
    'air but only into row that replaced it.\n' +
    'Settlement is NOT answer: it is stored in its own field, printed with its own\n' +
    'marker and label "settled on evidence (NOT user\'s words)", and it leaves\n' +
    'answer empty — so it can never be replayed as something user said, and their real\n' +
    'answer still overrides it in place later. Question is never deleted; it stays\n' +
    "readable on its task. NEVER settle genuine PREFERENCE, or call about user's\n" +
    'own machine, product or priorities — those stay parked for them however convenient\n' +
    'settling would be.',

  'question-revise':
    'REVISE unresolved question whose premises died — diagnosis it was written from\n' +
    'was later disproved, or it is stale or over-broad:\n' +
    '{"page":"question","task":"<id>","question":"<question id>","ask":"...","verify":"...","summary":"..."} —\n' +
    'any subset; superseded wording is kept readable (revisions[0] is always\n' +
    'original) and question stays unanswered. Correct it here instead of parking\n' +
    'SECOND question and asking user same thing twice, once wrongly. REFUSED once\n' +
    'question is answered or settled — rewriting ask would re-point words or\n' +
    'evidence already recorded against it.',

  'question-acknowledge':
    'ACKNOWLEDGE question USER has read resolution of:\n' +
    '{"page":"question","task":"<id>","question":"<qid>","acknowledge":true} — it leaves\n' +
    'Progress answered list WITHOUT being deleted, and\n' +
    '{"page":"question","acknowledge":true} (no task) reads acknowledged ones back.\n' +
    "This is USER's gesture, not yours, and it is REFUSED on question that is still\n" +
    'open: open one leaves board by being answered or settled, never by being\n' +
    'acknowledged.',

  'answer':
    "Record user's answer on embedded question and reopen its task for work.\n" +
    '"task": "<short-id>", "question": "<question id, as printed in questions block>",\n' +
    '"answer": "<their words, verbatim>". Never position: lists you read are filtered to\n' +
    'unanswered, so position addresses different question than one you meant.\n' +
    'Feedback-state tasks answer directly (no index) and REOPEN too — recording answer never\n' +
    'closes task; only {"page":"complete"} with passing check does. Task is actionable\n' +
    'again once ALL its questions are resolved.\n' +
    'THIS PAGE IS USER\'S VOICE AND NOTHING ELSE: "answer" is their words, verbatim. Never put\n' +
    'your own conclusion here, however well evidenced. Question that recorded evidence or code\n' +
    'ALREADY determines is SETTLED, not answered — {"page":"question","task":"<id>",\n' +
    '"question":"<qid>","settled":"...","evidence":"..."} — which resolves it without user, keeps\n' +
    'it visibly distinct from their words, and names what determined it ({"help":"question"}).\n' +
    'Decision YOU need FROM user belongs here (questions[]), never {"page":"note"} — that\n' +
    'page is other direction: something USER asked YOU, accumulated and reported once at\n' +
    'session end, never gating any task.',

  'note':
    'Mechanism B: accumulate something USER asked CLAUDE (context, explanation) —\n' +
    'INVERSE of {"page":"question"} (decision Claude needs FROM user). "ask": "<what they\n' +
    'asked>", optional "answer": "<your answer>" (address it right away — preferred) and optional\n' +
    '"task": "<short-id>" for context. Answer later with "noteId": "<id>" and "answer": "...".\n' +
    '"noteId" alone prints an answered note in full; re-sending "answer" replaces a wrong one.\n' +
    "One ask, one note: task already holding note on user's board refuses new one (lists it);\n" +
    'same ask reworded = answer existing one. Genuinely different ask: add "confirm": true.\n' +
    "THIS IS THE ROUTE FOR A REPLY THAT HAS TO REACH THEM: an answered note sits on the user's\n" +
    'Answers tab until they acknowledge it. A reply written to dx_notes through {"page":"enrich"}\n' +
    'is context for agents — the user never opens it, so an answer left there never arrives.\n' +
    "Never blocks, never gates any task's completion — every answered note is simply listed ONCE\n" +
    'in end-of-session report ("guide report") and then marked reported.\n' +
    'NEVER use this for genuine user-facing product/architecture decision — use {"page":"question"}\n' +
    'instead, whose answer path reopens task for real implementation.\n' +
    'USER clears one when they are done with it: {"page":"note","noteId":"<id>",\n' +
    '"acknowledge":true} takes it off Progress board WITHOUT deleting it, and\n' +
    '{"page":"note","acknowledge":true} (no id) reads acknowledged ones back.',

  'discovery':
    'Log finding onto task\'s dx_notes or shared context table. "text": "<the finding>"\n' +
    'and optional "task": "<short-id>" to attach it there.\n' +
    'Shared-context row written here (no "task") is readable and removable: {"page":"context",\n' +
    '"query":"<a word from it>"} finds it again (no id needed) and {"page":"delete-context",\n' +
    '"context":"<that id>"} takes it back out.',

  'state':
    'Set task\'s state. "to": one of: open, in-progress, feedback, archive.\n' +
    'NOT "done" — closing task goes through {"page":"complete"}, which demands evidence,\n' +
    'command it RUNS, and stated check+result per acceptance criterion. This page verifies\n' +
    'nothing, so it refuses that word and points there. Task that turns out not to be worth\n' +
    'doing is "archive", not done.\n' +
    'There is no "question" state either: park USER decision with {"page":"question",...}\n' +
    '(task becomes non-actionable until answered).\n' +
    '"in-progress" answers same bans {"page":"start"} does — one task at a time, and never\n' +
    'one that is dependency-blocked or sits under parked/blocked ancestor.\n' +
    'Reopening done task stamps audit note (prior evidence is stale) and CLEARS its\n' +
    "per-criterion verification (ac_checks) — old done verdict's claims do not survive rework.\n" +
    'One path to "done" here is USER\'s own hand on dashboard — host speaks as\n' +
    'user, and no payload agent writes can. It skips no gate you could\n' +
    'have satisfied: it runs no check and verifies no criterion, and it stamps task saying so.',

  'reject':
    "Send task BACK to worker with unmet criteria recorded on it — validate lane's\n" +
    'other verdict, inverse of {"page":"complete"}. "task": "<short-id>", "acGaps":\n' +
    '[{"ac":<1-based index into criteria board>,"gap":"<what is STILL MISSING>"}], optional\n' +
    '"reason": "<why, in one line>". Several entries may name same "ac".\n' +
    'USER RULING: unfinished work is NOT question. Criterion you found unmet goes here —\n' +
    'task returns to "open" and next worker reads each gap under its own criterion on\n' +
    'dispatch brief. {"page":"question"} is only for decision USER genuinely has to make.\n' +
    'Write gap as missing THING, not as failed check: next worker acts on your words\n' +
    'and cannot re-run check you did not describe.\n' +
    'Refused on in-progress task (worker holds it — log [finding] instead) and on\n' +
    'done/archived one (reopen via {"page":"state"} first). Every criterion met? Use\n' +
    '{"page":"complete"}, which runs check. Gaps are cleared when task completes.',

  'interrupt':
    'Pause current in-progress task (back to open) and start another. "task": "<short-id>"\n' +
    "of task to switch to. If target isn't tracked yet, capture it first.",

  'extend':
    'Add one subtask under task. "task": "<short-id>", "ask": "<title>", "verify":\n' +
    '"<done-when>", optional "summary", optional "acs": ["<outcome>", ...].\n' +
    'One criterion per independently checkable outcome: send them as "acs", or separate them\n' +
    'in "verify" with ";" and each clause is recorded as its own criterion.\n' +
    'AC = ONLY what task is VERIFIED against. Background, how-to-run note (dev server, port),\n' +
    'finding = task NOTE: "ask" body or {"page":"enrich"} — never AC.\n' +
    'It is NOT standalone filing: new task is CHILD, and its parent cannot complete\n' +
    'while it is unfinished. Use extend only for work parent genuinely owns. Follow-up work\n' +
    "user's request still needs, but that must not hold up parent, goes to\n" +
    '{"page":"capture"} with "followUpOf":"<this task id>" — subtask linked to this task\'s\n' +
    'messages, which this task completes past with "subtreeOwned": false. Finding unrelated\n' +
    'to those messages goes to {"page":"park"}, or {"page":"capture"} without "followUpOf"\n' +
    '(filed as finding of this task).\n' +
    'FINDING made while working parent (gap, bug it owns) → add "finding": true: child is\n' +
    "marked finding, served before parent's other subtasks, then parent, then other work.\n" +
    'FINDINGS OF ONE PASS GO IN ONE BASH COMMAND: finish pass first, then chain one\n' +
    '`guide step -` extend per finding in that command. First extend stops your run —\n' +
    'finding left for later call costs whole restart of parent.\n' +
    'Before calling this on "extend X" ask: resolve X to task(s) it already has, don\'t\n' +
    'guess new one. If you know (or can find) message that first raised X, check what it\n' +
    'already spawned: {"page":"chain","message":"<that msg id>","depth":0} lists its linked\n' +
    'tasks — extend one of those instead of minting duplicate. No message id in hand? Fall\n' +
    'back to {"page":"search","query":"X"} to find task directly. Only use this page once\n' +
    'you have named right parent — it never guesses target.\n' +
    'This page takes NO "acs", so child is filed with nothing to verify it against: write its\n' +
    'criteria in very next call, {"page":"revise","task":"<the new child id>","acs":["<AC>"]},\n' +
    'before anyone executes it. Criteria first, then work — {"help":"criteria"}.',

  'enrich':
    "Append freeform NOTE to task's dx_notes — background, nuance, findings; never something\n" +
    'task is verified against. "task": "<short-id>", "note": "<text>".\n' +
    'AGENT NOTE, NEVER DELIVERY TO THE USER: dx_notes is read by agents, never shown to the\n' +
    'user. A reply they must see is {"page":"note","ask":"<what they asked>","answer":"<the\n' +
    'reply>"} (their Answers tab); a decision only they can make is {"page":"question"} (their\n' +
    'Questions tab). An answer left here is one they never receive.\n' +
    'Add "premise": "holds" when note records that you checked task\'s problem against current\n' +
    'code and it is still there — it stamps task, so start stops asking until one of its files\n' +
    'moves. "files": [...] adds files you read for it to that watched list.\n' +
    'Note is NOT AC: AC (acs[], set via triage/capture/extend) is demand task must\n' +
    'satisfy and is what "complete" is checked against; enrich never changes acs and adding AC\n' +
    "is never done through enrich. If new context also means task's TITLE/SUMMARY/TAGS no\n" +
    'longer describe it, enrich does not touch those either — use {"page":"revise"}. See\n' +
    '{"help":"contract"} for acs-vs-context split this rests on.\n' +
    'Mid-flight: note on task somebody is EXECUTING reaches that worker only if write is\n' +
    'not holder-shaped — triage lane ("role":"triage"), supervisor or user\'s own\n' +
    'dashboard (both known to host, never declared in payload). Unlabelled enrich is read\n' +
    'as holder writing its own\n' +
    'note and stays silent on purpose.\n' +
    'Read notes back with {"page":"show","task":"<short-id>"} — check what task already\n' +
    'carries BEFORE appending, so same point is not recorded twice and later note that\n' +
    'overturns earlier one is written knowing what it overturns. Wrote one wrong?\n' +
    '{"page":"correct-note"} replaces its text; {"page":"supersede-note"} retires it into\n' +
    'note that governs instead.\n' +
    'EPISTEMIC STATUS: label KIND of every claim written into task — restatement strips\n' +
    'provenance. OBSERVED: say HOW (command run, file+lines, URL); only what was executed and\n' +
    'seen. HYPOTHESIS: causal story; executor RE-DERIVES it from fresh run. LOWER BOUND: date\n' +
    'every count and list, name KINDS searched, executor re-runs it — grep = floor, not inventory.\n' +
    'RECEIVED CLAIM, NEGATIVE CLAIM: {"help":"evidence"} · named traps: {"help":"traps"}.',

  // Why two topics and not one long block on `triage`: this prose is read at the moment a note is
  // WRITTEN, and guidance nobody finishes reading is guidance that does not work. The three labels
  // every note needs sit inline on triage/extract/enrich; the case law — the named traps, each
  // earned by a wasted cycle — is one hop away so it costs nothing to carry until it is cited.
  'evidence':
    'YOU, THE WORKER, CALL IT by labelling every claim you write into task. Copy this:\n' +
    "guide step - <<'JSON'\n" +
    '{"page":"enrich","task":"<id>","note":"OBSERVED: ran <test-cmd> src/foo.test.ts, 1 failed. HYPOTHESIS: empty input skips guard; re-derive from fresh run."}\n' +
    'JSON\n' +
    'EPISTEMIC STATUS of anything triage writes into task. FOUR kinds of claim; say which.\n' +
    'OBSERVED — say HOW it was observed: command run, file+lines read, URL rendered.\n' +
    'Nothing is OBSERVED unless that exact statement was executed and seen.\n' +
    'HYPOTHESIS — causal story ("X happens because Y"). Label it, and instruct executor to\n' +
    'RE-DERIVE it from fresh run. Carry that instruction on EVERY brief: wrong hypothesis with\n' +
    're-measure instruction costs nothing and comes back as finding; without it, it costs\n' +
    'task.\n' +
    'RECEIVED CLAIM — precedent found in repo. That pattern EXISTS is observation;\n' +
    'that it is CORRECT is not, and marking it OBSERVED is category error. Write "pattern X\n' +
    'exists at <path>, correctness UNVERIFIED" and say what would FALSIFY it. Keep that marker\n' +
    'when claim is restated into task body — restatement strips provenance, and\n' +
    'inherited claim is most dangerous once it reads like tested one.\n' +
    'LOWER BOUND — every count and every list is DATED and is FLOOR, never inventory. Say\n' +
    'which KINDS of thing search looked for, and tell executor to re-run it: "I grepped\n' +
    'for assignments" and "these are writers" are different claims and only first is true.\n' +
    'NEGATIVE CLAIM — "does not work at all", "is completely broken", "was lost in merge",\n' +
    '"already does X": never write one unless that exact statement was executed and observed.\n' +
    'Negative scope claim is one thing triage almost never measures. Write narrow thing\n' +
    'seen ("these N stories are blank") and mark generalisation HYPOTHESIS.\n' +
    'Named traps to cite by name: {"help":"traps"}.',

  // ONE place the prose rules live. They used to be repeated at every page that authors prose,
  // which is how a rule drifts: six copies, five of them stale. Every such page now carries a
  // one-line pointer here instead, and this is the page that actually states the rule.
  'writing':
    'HOW EVERY TEXT YOU WRITE MUST READ — user reads it, so do agents after you. ALL of it:\n' +
    'task fields ("ask", "verify", "summary", criteria, "constraints"), "evidence", notes,\n' +
    'progress/finding/decision lines, questions and answers, defer "reason"/"next", MCP asks,\n' +
    'final report. Rule same everywhere: MARKDOWN, plain words, context. UI renders it as\n' +
    'markdown, so markdown is display format, not nicety: 400-word paragraph is painted as\n' +
    '400-word paragraph.\n' +
    'WRITE IT FOR READER WHO WAS NOT THERE: every field is read LATER, in isolation — by\n' +
    'fresh worker, by validator, by user inspecting board — so it must name what, whom\n' +
    'and where in plain words. Never leave situation reader has to guess from context you did\n' +
    'not write.\n' +
    'FORMAT: short paragraphs split by blank line · "- " bullets for anything enumerable ·\n' +
    '`backticks` for identifiers, paths and commands · **bold** only for one thing that matters ·\n' +
    'no headings above "###", no ASCII tables, no wall of text.\n' +
    'LANGUAGE: same language as task, its messages and context this text is written\n' +
    'against — English only when nothing there names another. Plain sentences, acronyms expanded on\n' +
    'first use, and enough context for thing being described — not whole history around it.\n' +
    'ACCEPTANCE CRITERIA: one checkable statement each ("`guide step` rejects payload with no\n' +
    'task id"), never paragraph holding several.\n' +
    'TASKS ("ask", "verify", criteria): what is wanted and why, plain words — reader seeing only\n' +
    'this task knows what done looks like.\n' +
    'QUESTIONS have different reader — USER, who has not seen code, task or log, and is\n' +
    'interrupted. "ask" carries FULL context of decision: what task is for, what happened, why\n' +
    'it needs user, plain words; then real options as "- " list, tradeoff of each in clause.\n' +
    'No task ids, page names, file paths or jargon as only context.\n' +
    '"summary" ~10 plain words; "verify" says what answer unblocks work.\n' +
    'ANSWERS (settled questions, evidence, results, final report): same plain words, readable\n' +
    "markdown — what found or done, where to see it. Reply to USER has QUESTION's reader: someone\n" +
    'who never saw task understands it. Name what changed in plain words and where to see it.\n' +
    'No task ids, page names, internal feature terms ("index entry", "backfilled", "the brief")\n' +
    'or commit hashes as only context — id or hash may follow plain sentence, never replace it.\n' +
    'PROGRESS LINES: concrete and self-contained ("built X, wired Y, verified Z") — later resume\n' +
    'and validator read exactly those words.\n' +
    'NEW SITUATIONS: task and log give context → routine line needs none. Line about something\n' +
    'not yet explained there (failure, wait, surprise, plan change, deferral) gives full picture\n' +
    'alone, plain words: what happened, where, why it matters, what next. Independent reader\n' +
    'understands without asking.',

  'traps':
    'NAMED TRAPS behind {"help":"evidence"} — cite by name.\n' +
    'TESTS-ENCODE-THE-BUG — green spec is not evidence behaviour is correct; it may be\n' +
    'artefact HOLDING defect in place, because its author recorded output seen rather than\n' +
    'output owed. MEASUREMENT ASSERTION (contrast, colour, computed style, geometry) is\n' +
    'highest-risk shape: it returns plausible number even when subject never rendered,\n' +
    'whereas text or role assertion usually goes red. Fixture that contradicts invariant\n' +
    'production maintains is same trap. REQUIRED: any task whose AC is "make failing test pass", or\n' +
    'that cites passing spec as evidence area is safe, carries explicit AC asking whether\n' +
    'SPEC ITSELF IS RIGHT, and its completion note says whether assertion was changed and\n' +
    'why. When change makes unrelated-looking test fail, do not assume your change broke it.\n' +
    'VACUOUS FIXTURE — fixture BOTH candidate sources satisfy proves nothing and passes on day\n' +
    'one for wrong reason. Before accepting green on repointing or migration, name\n' +
    'source being pinned, name source being ruled out, and ask whether fixture gives them\n' +
    'DIFFERENT answers; if not, skew it until it does. Cousin of mutation-checking — test that\n' +
    'stays green when behaviour is removed and test that stays green whichever source is\n' +
    'used are same defect.\n' +
    'MISSING ROW — when fixture puts id in edge set, ask what deriving code does when\n' +
    'that id resolves to NOTHING, and state which FLAVOUR of nothing mock produces: dangling\n' +
    'id and throw answer OPPOSITELY (one reads as cleared, other as still blocking).\n' +
    'INVISIBLE WRITER — schema default, computed/VALUE column, DEFINE FIELD default or\n' +
    'ORM hook writes with NO assignment statement, so statement-shaped search misses it BY\n' +
    'CONSTRUCTION. Enumeration of writers must state which KINDS of writer it looked for.\n' +
    'PRESENCE IS NOT EXECUTION — registered step that never runs is indistinguishable from one\n' +
    'that RAN: present, exported, listed, type-checked, suite green, nothing done. When fix is\n' +
    '"add registered X" (migration, plugin, lint rule, hook, route), AC demands evidence X\n' +
    'RAN, never evidence that it exists.',

  'correct-note':
    'REPLACE text of ONE note on task — for note whose stored text is not what its\n' +
    'author wrote (classic: paragraph breaks stored as literal backslash-n).\n' +
    '  "task": "<short-id>", "note": "<the [dx……] id printed beside note>", "text": "<the\n' +
    '  corrected text>"\n' +
    'Id comes from {"page":"show"} — it is derived from note\'s TEXT, so it changes when\n' +
    'text does, and receipt prints new one. Send "note" alone to read current\n' +
    'text back before replacing it.\n' +
    'Both readings actually real (two honest rulings, later one governs)? Do not overwrite —\n' +
    '{"page":"supersede-note"} keeps both and marks which governs.',

  'supersede-note':
    'RETIRE one note by naming LATER note that governs instead. Both stay readable; every\n' +
    'surface that prints notes marks retired one RETIRED, so it stops reading as order.\n' +
    '  "task": "<short-id>", "note": "<id of note being retired>", "to": "<dx…… id of\n' +
    '  note that governs, OR its text>"   ·   undo with "clear": true\n' +
    '"note" names note that ALREADY EXISTS — it never takes note TEXT, since you cannot retire\n' +
    'note that was never written. "to" takes either: [dx……] id, or TEXT of governing\n' +
    'note, which this page then writes and retires into in SAME call (its receipt prints\n' +
    'new handle). "to" shaped like id that names no note is refused, not written as text.\n' +
    'Same shape as {"page":"supersede-context"}: target is note you distrust. Nothing is\n' +
    'retired into thin air — marker exists to name what to read instead.\n' +
    'Wrong WORDING rather than wrong ruling? That is {"page":"correct-note"}.',

  'delete-note':
    "REMOVE one note from task for good — board's remove control on context entry.\n" +
    '  "task": "<short-id>", "note": "<the [dx……] id printed beside note>", "confirm": true\n' +
    'Without "confirm" it prints note and removes nothing. Note that another note is\n' +
    'retired into is refused: deleting it would leave that marker naming nothing — clear\n' +
    'retirement first with {"page":"supersede-note","clear":true}.\n' +
    'Only WORDING wrong? {"page":"correct-note"}. Later ruling governs? {"page":"supersede-note"}.',

  'retract-answer':
    'MARK recorded ANSWER retracted — for answer USER gave and then corrected. Their\n' +
    'words are never rewritten: they stay readable verbatim, and every surface that prints\n' +
    'question marks them retracted INLINE, at answer, so wrong wording cannot be read as\n' +
    'current.\n' +
    '  "task": "<short-id>", "question": "<question id, as printed in questions block>",\n' +
    '  "to": "<the question id, task, note or prose that stands INSTEAD>", "evidence": "<what says\n' +
    "  answer was wrong — normally user's own later words, quoted>\n" +
    'Both "to" and "evidence" are required. Answer is never retracted into thin air (same\n' +
    'rule {"page":"supersede-context"} and settlement\'s evidence follow), and answer is\n' +
    "user's words, so it is never marked wrong on your say-so alone.\n" +
    'Question KEEPS its answer, so its task is not re-parked and work continues; whatever\n' +
    'replaces answer carries open decision. Park fresh {"page":"question"} if one is\n' +
    'still needed.\n' +
    'Refused on UNANSWERED question — there is nothing recorded to retract. Correct ask in\n' +
    'place with REVISE form of {"page":"question"} instead. SETTLEMENT is not answer\n' +
    "either: user's real answer overrides one in place.",

  'show':
    'READ one task by id — read-only. "task": "<short-id>" (omitted = in-progress task).\n' +
    'Prints: body, state/rank/tags/blockers, done-when, ACs, every LIVE dx_notes note in APPEND\n' +
    'ORDER (oldest first, LAST = current; retired ones only with "retiredNotes": true), work log, questions, subtasks, and how many shared-context\n' +
    'rows task cites. Writes NOTHING: no state change, no note appended, no change_notice\n' +
    'flushed — safe on done or archived task.\n' +
    'This is READ side of enrich. Pages that LOOK like read and are not: "work" ignores its\n' +
    'task argument, "state" and "note" only write, "thoughts" reads Claude-authored MESSAGES and\n' +
    'not dx_notes, and "context","task":X prints only shared-context rows behind task.\n' +
    'dx_notes carries no timestamps, so when two notes conflict LATER (lower in list) is\n' +
    'current ruling — say so on record with {"page":"supersede-note"}, which marks\n' +
    'stale one RETIRED, or fix note whose stored text is wrong with {"page":"correct-note"}.\n' +
    'Each note prints [dx……] id those two pages take, and note that states MEASUREMENT\n' +
    'and no way to re-take it is marked MEASURED-THEN — it was true when written and nothing\n' +
    'claims it still is, so re-measure before acting on it.\n' +
    'Ids are exact keys — {"page":"search"} ranks by MEANING and cannot find one; it now says so\n' +
    'instead of returning noise.',

  'writes':
    'READ what YOU already wrote — read-only. No fields (or "actor": "<session id>" to read\n' +
    "another worker's log). Lists writes that LANDED, newest first, with page, short id\n" +
    'it addressed and timestamp.\n' +
    'For resuming after kill: you were interrupted mid-flow and cannot tell which of your calls\n' +
    'committed. Every other page shows CURRENT state, from which landed write can only be\n' +
    'inferred — and inferring wrong means re-sending, which has already produced duplicate task.\n' +
    'Page listed here committed: do NOT re-send it. Page you sent that is missing did not: do.\n' +
    'Recorded automatically, only after write commits, so gate or refusal never appears.\n' +
    'Actor is session id from environment, so subagent and its parent have separate\n' +
    'logs — parent asking on dead worker\'s behalf must pass that worker\'s "actor". Logs are\n' +
    'capped at most recent entries and swept after seven days idle.',

  'moment':
    'Read-only: user rules for one moment of a task run, in full. "at": "start" | "progress" | "end".\n' +
    'Start, progress and complete pages already print them — no need to call this.',

  'handoff':
    'End THIS session and continue task in fresh one, when your own context has grown too\n' +
    'large to work in. "task": "<short-id>", "text": "<what you did since your last log entry, what\n' +
    'you found, and exact next step>". Text is appended to work log as "[handoff] …";\n' +
    'then return. Task stays in progress, and next worker starts NEW session briefed with\n' +
    'task and entire work log, so anything not logged is lost. Yours to call, never automatic.\n' +
    '"files": files and line ranges you already read — successor reads those, not search again.\n' +
    'Only verification and commit left? Finish them, do not hand off. Handoff repeating previous\n' +
    'one is refused: file what is left as child task ("extend") instead.\n' +
    'YOU, THE WORKER, CALL IT — nobody does it for you. Copy this, then return:\n' +
    "guide step - <<'JSON'\n" +
    '{"page":"handoff","task":"<id>","text":"Did X. Found Y. Next: run Z.","files":["src/a.ts:120-260"]}\n' +
    'JSON',

  'parallel': PARALLEL_HELP,

  'recipe':
    'RECIPES = how and where checks run (which files copied, what runs in real tree, what failure\n' +
    'means wrong place). Stored per folder, versioned, every write passes trial first.\n' +
    'READ: {"page":"recipe","op":"<op>"} → current body, version, history.\n' +
    'REVISE: {"page":"recipe","op":"<op>","recipe":<body>,"expect":<version you read>,"reason":"<why>","trial":["<argv>"]}\n' +
    '  No "expect" or stale one → refused; read again, decide again.\n' +
    'REUSE: op learned in other project → read page lists it; {"page":"recipe","op":"<op>","reuse":"<that folder>","trial":["<argv>"]} trials it here, adopts at machine level. Folder recipe here still wins.\n' +
    '  "trial" argv runs in throwaway copy of folder; exit 0 = adopted, else nothing written.\n' +
    'REVERT: same, "revert":<old version> instead of "recipe".\n' +
    'PIN: {"page":"recipe","op":"<op>","pin":true|false} — pinned op refuses automatic revision.\n' +
    'New op, none stored yet → {"page":"learn"}.',

  'learn':
    'LEARN = record NEW check operation from finding. Use when check failed for TOOL reason, not\n' +
    'code: copy lacked generated folder, command needs real tree, output means wrong place.\n' +
    '{"page":"learn","op":"<op>","recipe":<body>,"reason":"<finding it comes from>","trial":["<argv>"]}\n' +
    'Trial runs in throwaway copy; exit 0 = adopted at this folder, else nothing written.\n' +
    'Op already stored here → refused; change it with {"page":"recipe"} instead.',

  'ingest':
    'INGEST = user pasted docs link or note about how checks run → turn it into recipe PROPOSALS.\n' +
    'Read source, then one proposal per recipe change it implies:\n' +
    '{"page":"ingest","source":"<link or note>","proposals":[{"op":"<op>","recipe":<body>,"reason":"<what source says>","trial":["<argv>"]}]}\n' +
    'Each trial runs in throwaway copy; pass = awaiting-approval, fail = trial-failed. NOTHING applied.\n' +
    'List: {"page":"ingest"}. Apply/dismiss = USER only ("fromUser":true); agent never approves.',

  'defer':
    'WAIT WITHOUT WAITING. Task blocked until time (service out of tokens until reset) or until\n' +
    'user acts (account signed out) → defer, return. Never sleep, poll or loop: run holds lane,\n' +
    'nothing else served while you wait. Other tasks run meanwhile, same working tree.\n' +
    'MAY WAIT FOR: only things outside this tree that come back by themselves or via user —\n' +
    'external service, person, remote CI run or deploy you can re-query.\n' +
    'NEVER anything running here (tests, builds, servers): run ends at defer, what it started\n' +
    'dies with it, next task may change tree meanwhile. Run those to end inside your run.\n' +
    'Ask external services BEFORE editing → deferral leaves no half-done edits in shared tree.\n' +
    'Edits already made: name their files in "next".\n' +
    '"task": "<id>", "until": "<ISO time>" and/or "on": "<condition, e.g. mcp:jira>",\n' +
    '"reason": "<what it waits for>", "next": "<what to redo on return — exact call that\n' +
    'failed — then what follows>". Next worker starts from work log alone; "next" saves it\n' +
    're-doing research. Task back to open, not served until time passes and condition clears;\n' +
    'harness wakes it. `guide mcp` prints call when service out; fill its "next". Then:\n' +
    "guide step - <<'JSON'\n" +
    '{"page":"defer","task":"<id>","until":"2026-01-01T15:00:00Z","reason":"needs jira",\n' +
    ' "next":"re-ask jira for PROJ-12 fields; then fill config from them and run tests"}\n' +
    'JSON\n' +
    '"clear": true resumes deferred task at once (user\'s or host\'s call).',

  'research':
    'RESEARCH RUN BESIDE YOUR TASK. Question answered in parallel while you keep working. It sees\n' +
    'ONLY "context" you hand it, plus "skills" you name — no standing rules, no task brief.\n' +
    'Never served as task, never blocks complete. Caps: 3 running per task, 5 per run, 6 tracker-wide.\n' +
    'Same question still running on same task → existing record back, no second one.\n' +
    'Spawn: {"page":"research","task":"<id>","question":"<what to find out>","context":"<all it needs>","skills":["<name>"]}\n' +
    'List: {"page":"research","task":"<id>"}  ·  Read one (marks it read): add "id":"<rid>".\n' +
    'Record outcome (runner side): "id" + "answer", or "id" + "failed":"<why>" (+ "timedOut":true).\n' +
    'Read every answered record before complete — complete warns about unread ones. Running records\n' +
    'turn abandoned when your task completes or stops.',

  'park':
    "File something you found that is NOT your task's work — bug, failing test, uncommitted\n" +
    'leftovers, improvement — as Claude message, instead of fixing it inside wrong task\n' +
    'or dropping it. "text": "<what you found, where, how to see it>", "kind": "bug" |\n' +
    '"failing-test" | "leftover" | "improvement" | "other", "task": "<your task id>". It waits for\n' +
    'user to approve it before triage turns it into task, unless user turned autoaccept\n' +
    "on. Then carry on with your own task. User's capture policy, when set, is printed with it.\n" +
    'Send it without "text" to read policy first.\n' +
    'YOU, THE WORKER, CALL IT. Copy this — first policy, then finding:\n' +
    'guide step \'{"page":"park","task":"<id>","kind":"bug"}\'\n' +
    "guide step - <<'JSON'\n" +
    '{"page":"park","task":"<id>","kind":"bug","text":"foo.ts:42 crashes on empty input; run X"}\n' +
    'JSON',

  'findings':
    'USER\'s side of parked findings (Claude messages filed with {"page":"park"}). Bare, it\n' +
    'lists ones waiting for approval with autoaccept switch and capture policy. Writes\n' +
    'come only from user\'s dashboard: "approve": ["<msg id>"] queues them for triage, "dismiss": ["<msg id>"]\n' +
    '(+ "reason") drops them with recorded verdict, "disapprove": ["<msg id>"] takes approval\n' +
    'back while triage has not got it yet, "hold": ["<msg id>"] puts waiting one on hold (not\n' +
    'queued, not dismissed) and "unhold": ["<msg id>"] releases it, "edit": "<msg id>" + "text"\n' +
    'and/or "note" rewrites undecided one and sets user\'s context on it ("note": "" clears\n' +
    'it), "autoaccept": true|false, and\n' +
    '"policy": "<which findings to keep or discard>" ("" clears it). Not agent\'s page.',

  'inbox':
    "USER's side of untriaged messages (theirs and parked findings). Bare, it lists them with\n" +
    'where each stands: waiting (editable), being triaged, or taken over. Writes come only from\n' +
    'user\'s dashboard: "edit": "<msg id>" + "text" rewrites one (taken off triage run holding\n' +
    'it, then queued again), "takeover": "<msg id>" takes it from triage and holds it out of\n' +
    'queue, "release": "<msg id>" sends it back, "delete": "<msg id>" removes it for good —\n' +
    'first call is preview that writes nothing, "confirm": true deletes (taken off triage run too).\n' +
    "Not agent's page.",

  'progress':
    'Log real work-done DURING task, for handoff — never plan or claim. "task":\n' +
    '"<short-id>", "text": "<what you just actually accomplished>". Distinct from enrich\n' +
    "(freeform context) and from complete's final evidence stamp: this is append-only record\n" +
    'fresh worker resuming in-progress task (or later report) reads instead of having to\n' +
    "reconstruct or fabricate what happened. Shown on start (resuming) and on complete's evidence\n" +
    'prompt. Log it whenever you finish real chunk of work, not just at end.\n' +
    'Reasoning is part of handoff: record discovery as "[finding] <what you learned>" and\n' +
    'discarded/picked approach as "[decision] <what you chose and why>" in same text field —\n' +
    'later resume and validator read exactly those words.\n' +
    'YOU, THE WORKER, CALL IT after every real chunk of work. Copy this:\n' +
    "guide step - <<'JSON'\n" +
    '{"page":"progress","task":"<id>","text":"Built X, verified Y. [finding] Z was not obvious."}\n' +
    'JSON',

  // WHY THIS IS ONE TOPIC AND NOT A PARAGRAPH ON EVERY AC-TAKING PAGE. User ruling, 2026-09-21:
  // "coming up with ACs ahead of time is a nice thing, just also allow to add new ones, as they
  // may get discovered in the process of creation, as if it was TDD in a way, where we first add
  // specs, and then make sure we comply. This must be a part of prompts, to never miss it on any
  // stage where it is needed, but properly organized, if needed, to not blow prompts." So the
  // doctrine lives here in full and every stage that needs it (the task/triage brief, the
  // validator's brief, `ac`, `revise`, `extend`) carries one pointer line to it — the same
  // "pointer, not a copy" shape as {"help":"writing"}, because a rule copied into six places is a
  // rule that drifts in five of them.
  'criteria':
    'ACCEPTANCE CRITERIA ARE SPEC, and spec comes FIRST — same order as test-first:\n' +
    'state what must be true, then make it true. They are what {"page":"complete"} is checked\n' +
    'against, one by one, so work with no criteria is work nothing can confirm.\n' +
    'WHERE THEY ARE WRITTEN: triage and capture take "acs" from message; {"page":"revise",\n' +
    '"task":"<short-id>","acs":["<AC>"]} writes or adds them on ANY task, and is the only path for\n' +
    'task that has no message behind it; {"page":"extend"} files CHILD and takes no "acs", so\n' +
    "child's criteria are that revise call, made right after it, on new id.\n" +
    'EACH ONE is single checkable statement that names what would PROVE it, its PROOF KIND —\n' +
    'a run (test, build,\n' +
    'command and its output), a read that fails when false (fact on disk the work did not\n' +
    'write), or user confirming a look or wording. Doc or research deliverable names its\n' +
    'proof too (what a reader runs or checks it against). Criterion nobody can check is not\n' +
    'criterion: rewrite it until it says how it would be SEEN to be met. Wording that only\n' +
    'claims quality ("works properly", "cleaner") is refused at triage, revise and extend.\n' +
    'AC = ONLY what task is VERIFIED against. Background, how-to-run note (dev server, port),\n' +
    'finding = task NOTE: "ask" body or {"page":"enrich"} — never AC.\n' +
    'AN AC THAT ORDERS WORK — a wait, a {"page":"depends"} edge — must read the state of\n' +
    'every task it names FIRST: a wait on an already-finished task is no wait at all. The\n' +
    'page writes it and flags it, but it holds nothing until that task is reopened\n' +
    "(blockedness comes from the blocker's CURRENT state). So word the criterion over OPEN\n" +
    'blockers only, or name the already-done ones as satisfied up front.\n' +
    'NEW ONES GET DISCOVERED WHILE WORK HAPPENS, and that is expected, not failure of\n' +
    'filing — code shows edge case, second caller, another surface same fix has to\n' +
    'reach. APPEND it the moment you see it: same revise call, whose "acs" is append-only and\n' +
    'deduped, so nothing already agreed is lost. Log why it appeared ({"page":"progress","task":\n' +
    '"<id>","text":"[finding] AC added — <what work showed>"}), then SATISFY it in this run, or\n' +
    'file that piece as child task if it is its own unit of work. From then on it is part of\n' +
    'contract: validator checks it like every other criterion, and task does not complete\n' +
    'while it is unmet.\n' +
    'NEVER DROP CRITERION TO MAKE COMPLETION PASS. "acDrops" is for wording that was\n' +
    'MIS-SCOPED — it belongs on another task, or ask never contained it — which is why it is\n' +
    'confirm-gated and quotes every criterion it would remove: drop is decision human can\n' +
    'read back. Criterion you could not MEET is different thing entirely: leave it unverified,\n' +
    'say in log what stopped you, and hand task back. Recording check as you go:\n' +
    '{"help":"ac"} · how criterion must read: {"help":"writing"}.',

  'ac':
    'YOU, THE WORKER, CALL IT as soon as criterion is checked. Copy this — record check, or void one:\n' +
    "guide step - <<'JSON'\n" +
    '{"page":"ac","task":"<id>","acChecks":[{"ac":1,"checked":"<test-cmd> src/foo.test.ts","result":"4 passed, 0 failed"}]}\n' +
    'JSON\n' +
    'guide step \'{"page":"ac","task":"<id>","acChecks":[{"ac":1,"unverify":true}]}\'\n' +
    'Record or VOID per-criterion verification DURING work, so partial progress survives\n' +
    'interrupted run. "task": "<short-id>", "acChecks": [{"ac":N,"checked":"<the command you ran /\n' +
    'file+lines you read>","result":"<what it actually showed>"}] — one entry per criterion\n' +
    "you have verified. This is durable form of complete's gate: work page shows\n" +
    'running tally, and complete seeds its gate from it, so criteria already recorded stay\n' +
    'verified — final call only fills what is still open.\n' +
    'Earlier check may STOP holding — rework broke it, or validator found it did not:\n' +
    '{"ac":N,"unverify":true} returns criterion N to unverified, so claim is never left\n' +
    'standing when it is no longer true. Same entry shape as complete\'s "acChecks".\n' +
    'Criteria themselves are SPEC, written before work, and new one discovered while\n' +
    'you work is APPENDED rather than carried in your head — {"help":"criteria"}.',

  'delete':
    'Remove task and its entire subtree. Requires "confirm": true. Irreversible.\n' +
    'Questions parked on any of those rows are destroyed with them — delete never carries or\n' +
    'moves them. Un-confirmed preview quotes every UNANSWERED one with\n' +
    '{"page":"question",…,"move_to":"<task>"} command that saves it first.',

  'context':
    'READ shared context table — what {"page":"discovery"} writes when it is given no "task".\n' +
    "Read-only, and counterpart to that write: discovery receipt prints row's id once,\n" +
    'this page finds row again without it.\n' +
    '  "query": "<free text>"  rows whose TEXT contains it, then semantic neighbours\n' +
    '  "task": "<short-id>"    rows behind that task\'s context refs (what "[+N ctx]" hides)\n' +
    '  "view": "orphaned"      rows no task references, counting down to expiry, closest first\n' +
    '  (nothing)               whole table, newest first; "limit" defaults to 20\n' +
    'Every row comes back with its own short id and FULL text, so {"page":"delete-context"} can\n' +
    'be aimed at anything you find here. Row another one has RETIRED is flagged "SUPERSEDED by\n' +
    '<id>" and sorted below every live match; row that replaced it says "supersedes <id>".',

  'topic':
    'Per-tag INDEX of reusable context — rules, patterns, preferences and standing answers,\n' +
    'filed under SUBJECT they are about instead of under task. Say thing once here and\n' +
    'every task carrying that tag can be briefed from it, instead of it being restated per task.\n' +
    '  (nothing)                  index: every tag that has context, and how much\n' +
    '  "tag": "<tag>"             read one tag back — title and one-line rule per entry, with its id\n' +
    '                             and ALL its tags; any tag, set on task or not\n' +
    '  "tags": ["<a>","<b>"]      read several at once — every entry under ANY of them, once\n' +
    '  "tag"/"tags" + "topicIds": ["<id>"]   load entries you chose, in full and verbatim\n' +
    '  "tag" + "text" + "rule"    file entry under that tag; "rule" = ONE line, required — same text under second\n' +
    '                             tag adds that tag to one entry, it is never copied\n' +
    '                             optional: "tagDescriptions": {"<tag>":"<one line>"}\n' +
    '  "topicId": "<id>", "clear": true, "confirm": true      remove one entry\n' +
    '  filing + "mergeWith": ["<id>"]   new rule + named entries become ONE entry: every old line,\n' +
    '                             rule and tag kept (missing ones appended verbatim), oldest id kept\n' +
    '  filing + "distinct": true  file beside rule page flagged as likely restatement\n' +
    '  "topicId" + "splitInto": [{"tags","text","rule"},...]   split entry covering separate subjects;\n' +
    '                             refused unless every original line, rule and tag lands in some part\n' +
    'OVERLAP: rule filed under shared tag with near-same title+rule words is refused, names\n' +
    'entry — same rule: "mergeWith"; then split if result spans two subjects. Triage "rule" objects\n' +
    'take "mergeWith"/"distinct" too.\n' +
    '  "task": "<short id>"       rank index against ONE task: what each subject is about,\n' +
    '                             closest first, so you can judge which ones it is actually about\n' +
    '  "task" + "tags": ["<tag>"] set ones that apply (adds to task\'s tags, never\n' +
    '                             replaces them; only tags index carries)\n' +
    'SEARCH IT AT FOUR MOMENTS — before starting task, after reviewing it, when you extend its\n' +
    'context, and when its tags change. Ranking is HINT for ordering: judge topic way\n' +
    "you judge skill by its description, and read tag's titles before you set it.\n" +
    'Writing APPENDS — second entry under tag never overwrites first, and re-sending\n' +
    'identical text writes nothing twice. Text comes back exactly as authored, never clamped.\n' +
    'ONE SUBJECT TAG PER ENTRY by default. Second tag only when rule governs two subjects\n' +
    'worked on separately; task carrying either is briefed with it once. Never synonyms side\n' +
    'by side ("ui"+"ux", "vcs"+"version-control", "test"+"tdd"): one subject, one tag. Every title and entry is shown with\n' +
    'ALL its tags: skip one found through tag whose other tags say it is not your subject.\n' +
    'Tag it way TASKS are tagged and spell it identically (e.g. "ui"):\n' +
    "tag is stored verbatim so it matches task's own tags.\n" +
    'PICK TAG: REUSE one index already carries ({"page":"topic"}) before coining one.\n' +
    'new tag is lowercase-hyphenated, one subject, broad enough to gather more rules ("test",\n' +
    'not "blackbox-test-for-login"), flat — no "/"; rule for one area carries area tag too.\nNever vague ' +
    '("misc", "important", "decision", "workflow"), kind of task ("bug", "feature" — rule for\n' +
    'every one goes under "all-work"), or about index itself ("rule", "topic").\n' +
    'SCOPE: entry covers only folder holding this .guide — "commit" = commit files under it.\n' +
    'WRITE TEXT: first line short declarative title ("Tests are black-box only") — it is\n' +
    'what reader scanning index sees — then full rule below it, unless title says it all.\n' +
    'WRITE RULE: "rule" is ONE line saying what to do ("Size token-waste work by measured share").\n' +
    'Task brief prints title + rule only; body loads on demand. Edit keeps stored rule unless sent.\n' +
    'CHANGE STANDING RULE — every worker may, whenever work shows one missing, wrong or duplicated:\n' +
    '  ADD     file it: "tag" + "text" + "rule" (above).\n' +
    '  FIX     file corrected entry under same tag, then retire old one by its id.\n' +
    '  MERGE   two entries say one thing: file the combined rule + "mergeWith": ["<old id>"].\n' +
    '  RETIRE  rule no longer true: "topicId" + "clear" (preview), then again with "confirm": true.\n' +
    'NOT {"page":"discovery"}, which\n' +
    'writes task-owned context row that expires once no task cites it — standing rule filed\n' +
    'there dies with last task that needed it.\n' +
    `TRIGGER TAGS (${TRIGGER_TAGS.map(t => `"${t}"`).join(', ')}) name moment, not subject:\n` +
    '"question" entries are read on EVERY question worker raises, whether or not task\n' +
    'carries tag. "all-work" entries are briefed to EVERY worker starting any task — file\n' +
    'there rule for how to do all work ("tests first for every feature and bug fix").\n' +
    'Set is fixed in code; nobody coins new one.\n' +
    `LANE TAGS (${LANE_TAGS.map(t => `"${t}"`).join(', ')}) limit entry to workers of one lane:\n` +
    'alone, every worker of that lane is briefed with it; beside subject tag, only that\n' +
    "lane's workers on tasks carrying subject. No lane tag = any lane. Fixed in code too.\n" +
    `MOMENT TAGS (${MOMENT_TAGS.map(t => `"${t}"`).join(', ')}) limit entry to one point of task run:\n` +
    'alone, every task reads it at that moment — no "all-work" beside it. Fixed in code too.',

  'delete-context':
    'Remove ONE row from shared context table (what {"page":"discovery"} writes when it is\n' +
    'given no "task"). "context": "<context short id>", then "confirm": true. First call is\n' +
    'preview: it prints row and how many tasks reference it, and writes nothing.\n' +
    'Every task referencing row has that reference stripped automatically. Only named row\n' +
    'is removed — nothing cascades, unlike {"page":"delete"} which takes task AND its subtree.\n' +
    'Irreversible.',

  'link-context':
    'CITE EXISTING shared-context row from task — write side of task.context_refs, and\n' +
    'only thing that takes row OFF its orphan countdown. Row written by\n' +
    '{"page":"discovery"} (with no "task") is born referenced by nothing and starts counting down\n' +
    'to deletion; citing it from task that needs it stops clock and makes it show up in\n' +
    '{"page":"context","task":"<id>"} for whoever works that task next.\n' +
    '  "task": "<short id>", "context": "<context short id>"\n' +
    '  "clear": true                              stop citing it (countdown restarts if no\n' +
    '                                             other task cites it)\n' +
    'Safe to repeat — second identical call changes nothing. Row must already exist (write\n' +
    'new one with {"page":"discovery"} first), and RETIRED row is refused: refusal names\n' +
    'live row that replaced it, so no task is ever briefed from something flagged\n' +
    '"do not act on it".',

  'supersede-context':
    'RETIRE one shared-context row because newer one replaced it — third state between\n' +
    'leaving wrong finding in place (where it keeps being taught as fact) and deleting it\n' +
    '(which destroys evidence of what was believed and why).\n' +
    '  "context": "<id of row being retired>", "to": "<id of row that replaces it>"\n' +
    '  "clear": true                              undo it — that row is active again\n' +
    'One call, no confirmation: nothing is destroyed and "clear" reverses it. Retired row\n' +
    'stays readable in {"page":"context"} but is flagged "SUPERSEDED by <id>" and sorted BELOW\n' +
    'every live match, and replacement is flagged "supersedes <id>" — so reader who finds\n' +
    'either one is told about other without knowing this page exists.',

  'correct-context':
    'Flag ONE point in shared-context row as corrected by another row, WITHOUT retiring\n' +
    'rest of it — lighter half of {"page":"supersede-context"}, for row that is right\n' +
    'except on one sentence (retiring that row would retract everything in it that still holds).\n' +
    '  "context": "<id of partly stale row>", "to": "<id of row that corrects it>"\n' +
    '  "clear": true                              drop that one pointer (needs "to" as well)\n' +
    'Flagged row STAYS LIVE: it keeps its full text, keeps every task reference (nothing is\n' +
    'repointed — it is still right row to brief from) and is NOT sorted below live matches.\n' +
    'It gains one line, "partly corrected by <id> — rest of this row stands", and\n' +
    'correcting row gains mirror line "partly corrects <id>" — so reader who finds either\n' +
    'one is told about other. One correcting row can be pointed at several stale rows.\n' +
    'Nothing is rewritten: original wording stays exactly as it was recorded.',

  'questions':
    'Every UNRESOLVED question in tracker, in one read-only listing, and route back from\n' +
    'question id to task it is parked on. Questions are embedded ON task, so until this page\n' +
    'every route ran task -> question only: holding just id left you with no way to find task.\n' +
    '  {"page":"questions"}                    list them all, oldest first — each entry names\n' +
    "                                          question id, its task's id and title, and ask\n" +
    '  "question": "<qid>"                     resolve ONE id to its owning task and print full ask\n' +
    'Every entry prints ready-to-send JSON for next hop, so question -> task is one\n' +
    'copy-paste. Read form also works on ANSWERED or SETTLED question — that is how you read\n' +
    'resolution back. This page writes NOTHING: only USER answers ({"page":"answer"}), and\n' +
    'moving, revising or settling is {"page":"question"}.',

  'skills':
    'Skills by tag. Brief lists tags with skill names; this page prints full descriptions.\n' +
    '  {"page":"skills"}                        tag line: every tag and its skills\n' +
    '  "tags": ["<tag>", ...]                   skills under ANY listed tag (union). Unknown tag:\n' +
    '                                           substring match over tag names, else nearest tags\n' +
    '  "search": "<words>"                      skills whose name or description holds the words\n' +
    '  "all": true                              every skill, full description\n' +
    '  "untagged": true                         tagging task only: rules + skills to tag\n' +
    '  "tagged": {"<skill>":{"tags":[..]}}, "meanings": {"<tag>":"<meaning>"}   tagging task\'s write\n' +
    '  ("tagDescriptions" = same as "meanings"; optional)\n' +
    'Each hit: name, tags, description, SKILL.md path. Load it: Skill tool with the name; no\n' +
    'Skill tool = Read SKILL.md. "catalog"/"fileTagTask" are the host\'s.',

  'expiring':
    'Everything deletion COUNTDOWN is running out on, in one read-only listing, closest to\n' +
    'expiry first: archived tasks (counter stamped by {"page":"archive-done"}) and shared-context\n' +
    'rows no task references any more. Until this page, only announcement either got was\n' +
    'completion receipt on step that ENDED countdown — too late to act on.\n' +
    '  "limit": <n>   how many rows to print (default 20)\n' +
    'One counter step = one ROOT-task completion, and bulk operations stamp whole cohort with\n' +
    'same number, so they all land together. Row at |0 was announced once and is waiting\n' +
    'for deliberate delete. This page writes NOTHING: keep task with {"page":"state","task":\n' +
    '"<id>","to":"open"}, remove with {"page":"delete"} or {"page":"delete-context"}.',

  'archive-done': 'Convert every [done] task to [archived]. Requires "confirm": true.',

  'merge':
    'Fold DUPLICATE task into task that survives. Two ids plus confirm: "task":\n' +
    '"<short-id of duplicate, row that disappears>", "to": "<short-id of task that\n' +
    'KEEPS its id>", then "confirm":true. Nothing is written before confirm call — sending\n' +
    'only "task" prints duplicate and asks for "to"; sending both prints what fold would\n' +
    'do and asks for confirm.\n' +
    "Target gains duplicate's messages, ACs, files and reference edges, its\n" +
    'title/summary/verify/why appended as note, and its children reparented; notes and message\n' +
    'context are repointed and closed target is reopened. Duplicate row is then deleted.\n' +
    "Duplicate's EMBEDDED questions are CARRIED onto target too, answered ones as history\n" +
    'and UNRESOLVED ones still unresolved — so parked user decision is never destroyed by\n' +
    'fold, and unresolved one parks TARGET until it is answered. Confirm preview names\n' +
    'each unresolved question with exact {"page":"question",…,"move_to":"<task>"} command that\n' +
    'relocates it, for decision that belongs on some other task instead.\n' +
    'SETTLING MERGE NOMINATION as separate work is SAME page, and answer to half of\n' +
    'them: "task": "<the flagged task>", "to": "<the other one>", "separate": true, "why":\n' +
    '"<what makes them different jobs>". It merges NOTHING — it records your ruling on\n' +
    'flagged task so pair is never flagged again, and your words are what next reader of\n' +
    'it sees. No confirm, because nothing is destroyed. Nomination came from wording\n' +
    'similarity alone, which on tracker this size hits unrelated tasks routinely, so READ BOTH\n' +
    'tickets ({"page":"show","task":"<id>"}) and rule. That call is yours, not user\'s — park\n' +
    '{"page":"question"} only if you have read both and genuinely cannot tell.\n' +
    'Not {"page":"group"} (gather siblings under one parent, all rows survive) and not\n' +
    '{"page":"move"} (reparent one task, nothing is folded).',

  'move':
    'YOU, THE WORKER, CALL IT to reparent task, or to lift it to root. Copy this:\n' +
    'guide step \'{"page":"move","task":"<id>","parent":"<new-parent>"}\'\n' +
    'guide step \'{"page":"move","task":"<id>","parent":null}\'\n' +
    'Reparent task to new parent (or root). "task": "<short-id>", "parent": "<new-parent>"\n' +
    'or "parent": null for root — literal null, not word "root". "parent" that matches\n' +
    'no task is refused by name and task stays where it is; it is never read as root. Omitting\n' +
    '"parent" is not root either — it re-prompts. Cycle detection prevents descendant-as-parent.',

  'move-folder':
    "Move task, or message, into ANOTHER folder's tracker — and everything linked to it with it.\n" +
    'guide step \'{"page":"move-folder","task":"<id>","folder":"/abs/path/to/other/folder"}\'\n' +
    'guide step \'{"page":"move-folder","message":"<id>","folder":"/abs/path/to/other/folder"}\'\n' +
    'Task takes its subtree, messages it was filed from and its notes; message takes every\n' +
    'task filed from it. Repeated until nothing new joins. Attachments go with their message;\n' +
    'linked context entries are copied. Ids stay same. Without "confirm":true it lists what\n' +
    'would move and writes nothing. Refused while worker holds any task in move, or (for\n' +
    "agent) while triage run reads any message in it; user's move takes message off that run.",

  'next':
    'Read-only: ONE task router would serve next, or none-line saying how many rows are\n' +
    'blocked or parked on question. No required fields; "role":"task"|"triage" narrows lane.\n' +
    'It NEVER claims task — this is safe probe, unlike bare router or {"page":"start"}.\n' +
    'Closing "Work it:" line is payload that would start it.',

  'order':
    'YOU, THE WORKER, CALL IT to read priority order. Copy this:\n' +
    'guide step \'{"page":"order"}\'\n' +
    'Show standing priority order — read only, writes nothing. No "task" needed: it lists\n' +
    'every marked task strongest-first, names router\'s next pick, and answers "why this one"\n' +
    'for it. Every other view of queue is side effect of mutating it ("prioritize" prints it\n' +
    'only after placing/lifting mark); this is one page for "what is order?" on its own.\n' +
    'It is NOT whole queue and does not pretend to be: MARKED tasks only, terminal rows left\n' +
    'out of served listing (they can never be handed to anyone), and line naming how many\n' +
    'open tasks carry no mark at all — those are served after every row it shows.\n' +
    'Rows print each task\'s one-line "summary", not its title: title here is whole filing.',

  'prioritize':
    'YOU, THE WORKER, CALL IT to place task by naming neighbour. Copy this:\n' +
    'guide step \'{"page":"prioritize","task":"<id>","before":"<other-id>"}\'\n' +
    'Rank task above other open work. "task": "<short-id>" — router serves it, and every\n' +
    'open task in its subtree, before anything unprioritized. Precedence is DERIVED from ancestry,\n' +
    'so splitting/extending/moving priority keeps lane: subtask added later inherits it,\n' +
    'and subtree is finished before unrelated work resumes.\n' +
    'Prioritizing several tasks queues them in order you named them (first named, first served);\n' +
    're-sending on already-prioritized task changes nothing.\n' +
    'Lift it again with "clear": true so finished priority never stays wedged at front.\n' +
    'RELATIVE placement — form to reach for, because it needs no arithmetic and renumbers\n' +
    'nothing: "before": "<other-id>" ranks it strictly ahead of that task, "after": "<other-id>"\n' +
    'strictly behind it and ahead of whatever followed, and "first": true puts it at front.\n' +
    'Rank lands MIDWAY between two neighbours (6 and 7 -> 6.5), so there is always room to\n' +
    'insert again and no other task is ever touched. Never send rank yourself — name task.\n' +
    'Anchor that carries NO mark is given one at bottom of order, right next to\n' +
    'task being placed, so family stays adjacent instead of call being refused.\n' +
    'Every placement echoes which two marks rank LANDED between, read back from order.',

  'depends':
    'Declare what task waits on: {"page":"depends","task":"<short-id>","on":["<blocker-id>"]}.\n' +
    'Waiting task AND its whole subtree stay out of router until every task it names is\n' +
    'done — wait is transitive, so chain (Waits on B, B waits on C) is resolved end to end\n' +
    'and page prints full chain back. Cycles are refused: two tasks can never wait on each\n' +
    'other. Completing blocker lifts wait automatically; "clear": true lifts it by hand,\n' +
    'either for ids in "on" or for every wait when "on" is omitted.\n' +
    "Wait on task's OWN subtask is refused: parent already waits for every subtask.\n" +
    'READ it with task ALONE: {"page":"depends","task":"<short-id>"} prints current chain\n' +
    '(and says `waits on nothing` when there is none) and writes nothing — no mutation needed to\n' +
    'find out what row is waiting on.',

  'reorder':
    'Change task\'s position among its siblings. "task": "<short-id>", "position": <new-index>.',

  'group':
    'YOU, THE WORKER, CALL IT to gather siblings under one parent. Copy this:\n' +
    'guide step \'{"page":"group","parent":"<id>","children":["<id1>","<id2>"]}\'\n' +
    'Gather tasks under common parent. "parent": "<short-id>", "children": ["id1", "id2", ...].\n' +
    'CREATE parent instead of naming one: drop "parent" and send "ask": "<new parent title>" +\n' +
    '"summary": "<one line>" — new umbrella is inserted at children\'s own level and its id\n' +
    'is reported. Children must already share one parent; move them to same parent first.',

  'search':
    'YOU, THE WORKER, CALL IT to find task by meaning. Copy this:\n' +
    'guide step \'{"page":"search","query":"empty input crash in foo"}\'\n' +
    'Semantic search over all tasks. "query": "<free text>" — returns matches by 384-dim\n' +
    'cosine similarity embedding.',

  'retag':
    'YOU, THE WORKER, CALL IT to tag tasks. Copy this:\n' +
    'guide step \'{"page":"retag","tag":"tracker-help","tasks":["<id>"]}\'\n' +
    'Apply tag to one or more tasks. "tag": "<topic>", "tasks": ["<short-id>", ...].\n' +
    'Tag = reusable topic, one or two lowercase words; new tag naming one task is refused.\n' +
    'Typically surfaced automatically when new tag is created via extract/capture.\n' +
    'Optional: "tagDescriptions": {"<tag>":"<one line>"} stores what tag means.',

  'tag-alias':
    'YOU, THE WORKER, CALL IT to read or edit tag aliases. Copy this:\n' +
    'guide step \'{"page":"tag-alias","tag":"vcs","add":["version-control"]}\'\n' +
    'Alias = other word for same subject. Rule filed under alias is refused and names tag\n' +
    'to use, so one subject never splits across two words.\n' +
    '  "tag": "<existing tag>"           bare = print its aliases\n' +
    '  "add": ["<word>", ...]            make each word alias of tag\n' +
    '  "remove": ["<word>", ...]         drop each alias\n' +
    'Refused, nothing written: unknown tag, scope tag, word that is tag itself, or word\n' +
    'another tag already holds.',

  'rename-tag':
    'YOU, THE WORKER, CALL IT to rename a tag. Copy this:\n' +
    'guide step \'{"page":"rename-tag","from":"ux","to":"ui"}\'\n' +
    'Rows link tags by id, so rename writes only tag row. "to" already a tag = merge: every\n' +
    'task, context, rule and skill moves onto it, its description stays, "from" is deleted.\n' +
    'Tasks carrying tag are re-embedded.\n' +
    'Refused, nothing written: unknown "from", scope tag (lane/*, moment/*, all-work,\n' +
    'question), same name, or "to" that is alias of another tag.',

  'chain':
    'Read-only context: walk previous messages (prev links) starting from current\n' +
    'unprocessed message. Each fenced with its linked tasks. "depth": N to go further back.\n' +
    'Also message → task PROVENANCE lookup: "message": "<any msg id>" (processed or not)\n' +
    'jumps walk to that message and prints its linked tasks — task(s) that message\n' +
    'already spawned. Use "depth": 0 to see just that one message\'s links, nothing further back.\n' +
    'USE THIS before creating new task on "extend X" request: find (or recall) message\n' +
    'that first asked for X, then {"page":"chain","message":"<that id>","depth":0} to see what it\n' +
    'already spawned. Live match → {"page":"extend","task":"<that id>",...} (or triage\n' +
    '"link" verdict) reuses it; only mint new task when nothing already covers X. This is how\n' +
    'agent resolves "extend X" without guessing or duplicating — see {"help":"contract"}.',

  'thoughts':
    'Agent-only, on-demand read of Claude-authored rows (author="claude") — never rendered to\n' +
    'user, never in unprocessed queue, never gate. Pull it when task/topic needs\n' +
    'context from something Claude itself said earlier. "query": "<text>" substring-filters;\n' +
    'omitted → most recent "limit" (default 20).',

  'batch':
    'Apply template of subtasks to multiple discovered targets. Use when same work\n' +
    'needs doing for many items (e.g. "add tests to every component").\n' +
    '  1. Capture high-level task.\n' +
    '  2. Set template: {"page":"batch","task":"<id>","template":[\n' +
    '       {"title":"Add tests for {target}","verify":"<test command> {target}"}\n' +
    '     ]}\n' +
    '  3. Add targets: {"page":"batch","task":"<id>","targets":["A","B"]}\n' +
    '  4. Confirm to generate per-target group tasks with templated subtasks.\n' +
    "  5. Work through each target's subtasks.\n" +
    '  6. Recurse: call batch on target group (template inherited) with sub-targets.\n' +
    '  {target} in title/verify/summary is replaced with each target name.\n' +
    '  Add targets incrementally — new ones generate without redoing existing.',

  'retriage':
    'Correction: send processed message(s) back to unprocessed pool for fresh verdict.\n' +
    'Linked tasks are kept. Requires "confirm": true.',

  'contract':
    'YOU, THE WORKER, CALL IT to read rule group you need. Copy this:\n' +
    'guide step \'{"help":"contract-worker"}\'\n' +
    'Task management rules — everything task, ask and criterion is governed by, grouped:\n' +
    '\n' +
    '  EXECUTION: one task, one subagent, one at a time, and what completion must prove:\n' +
    '    {"help":"contract-worker"}.\n' +
    '  EXTRACTION: how ask becomes tasks — one task per AC, re-asks, unlinked messages:\n' +
    '    {"help":"contract-extract"}.\n' +
    '  OVERLAP: overlapping asks, extend, respawning umbrella, merge-then-split:\n' +
    '    {"help":"contract-merge"}.\n' +
    '  ACs vs NOTES: two different things, never conflated:\n' +
    '    {"help":"contract-context"}.\n' +
    '  EDITING: adding AC never rewrites title/summary/tags:\n' +
    '    {"help":"contract-edit"}.\n' +
    '  PLACEMENT: where new/enriched work sits among open tasks:\n' +
    '    {"help":"contract-schedule"}.',

  'contract-worker':
    'YOU, THE WORKER, CALL IT to complete against named artifact. Copy this:\n' +
    "guide step - <<'JSON'\n" +
    '{"page":"complete","task":"<id>","evidence":"src/foo.test.ts failed before fix and passes after it.","check":"<test-cmd> src/foo.test.ts"}\n' +
    'JSON\n' +
    'ONE TASK, ONE SUBAGENT, ONE AT TIME. Started task is executed by FRESH\n' +
    'subagent, never in main thread — main thread only drives step protocol.\n' +
    'VERIFY must NAME exact target artifact + evidence (story id/URL/file+command) —\n' +
    'surface USER is looking at. Complete ONLY with fresh evidence produced\n' +
    'against that named artifact.\n' +
    'BUG is fixed test-first: write test that reproduces it, watch it FAIL, then\n' +
    'fix — completion evidence names that test.',

  'contract-extract':
    'YOU, THE WORKER, CALL IT once per outcome, one criterion each. Copy this:\n' +
    "guide step - <<'JSON'\n" +
    '{"page":"extend","task":"<id>","ask":"Add --x flag","verify":"guide --x prints X","acs":["guide --x prints X"]}\n' +
    'JSON\n' +
    'PER MESSAGE, extract to MAXIMUM: one task per AC, finer ACs become subtasks.\n' +
    'Duplicates are DELIBERATE re-asks, re-extract them in full.\n' +
    'Message stays UNLINKED only if it implies zero work, and only after reading\n' +
    'previous message + its linked tasks for context.',

  'contract-merge':
    'YOU, THE WORKER, CALL IT to see what ask already spawned. Copy this:\n' +
    'guide step \'{"page":"chain","message":"<msg id>","depth":0}\'\n' +
    'OVERLAPPING ASK → merge/extend existing item (via step protocol), not new task.\n' +
    '"extend X" ask: look up what X already spawned before creating anything —\n' +
    '{"page":"chain","message":"<X\'s originating msg id>","depth":0} returns its linked\n' +
    'task(s) (message → task provenance); no msg id in hand → {"page":"search","query":"X"}.\n' +
    'See {"help":"chain"} / {"help":"extend"}.\n' +
    'RESPAWNING UMBRELLA → enumerate its old children first so nothing is lost.\n' +
    'MERGE-THEN-SPLIT: when several OPEN tasks share topic but do not fully overlap (e.g.\n' +
    'one says "enrichment should update tags", another says "enrichment should update\n' +
    'embedding"), do not leave them as separate siblings and do not force one into\n' +
    "other. First merge/group them under shared topic — preserving each task's own\n" +
    'extra context (dx_notes, ACs) rather than dropping parts that do not overlap —\n' +
    'then split that merged group into properly grouped and sequenced subtasks, one AC\n' +
    'each. This is default move for overlapping-but-not-identical asks, not special\n' +
    'case reserved for when user explicitly asks for it.',

  'contract-context':
    'YOU, THE WORKER, CALL IT to add context, never criterion. Copy this:\n' +
    "guide step - <<'JSON'\n" +
    '{"page":"enrich","task":"<id>","note":"Background: foo.ts was split from bar.ts in 2026-08."}\n' +
    'JSON\n' +
    'ACs vs NOTES — two different things, never conflate them:\n' +
    '  · acs[] (triage/capture/extend/link) = what task is VERIFIED against — demand\n' +
    "    from user's message. Cold worker reads acs to know what to build/prove.\n" +
    '  · dx_notes ("enrich") = freeform NOTE that enriches understanding — background,\n' +
    '    nuance, prior findings. Never checked at completion; never mistaken for AC.',

  'contract-edit':
    'YOU, THE WORKER, CALL IT when new criterion changes gist. Copy this:\n' +
    "guide step - <<'JSON'\n" +
    '{"page":"revise","task":"<id>","summary":"Add --x flag and document it","tags":["cli"]}\n' +
    'JSON\n' +
    'ADDING AC NEVER SILENTLY REWRITES title/summary/tags — tracker has no model\n' +
    'inside it to judge whether new wording still fits, so it never guesses. Every AC-add\n' +
    'site (triage link/merge) instead PRINTS "reconsider title/summary/tags" nudge\n' +
    'naming task; agent that read new AC judges whether gist changed and,\n' +
    'if so, calls {"page":"revise",...} to rewrite them. Revising title/summary/tags\n' +
    'recomputes embedding automatically (updateTaskFields) — no separate regen step\n' +
    'exists or is needed. See {"help":"revise"}.',

  'contract-schedule':
    'YOU, THE WORKER, CALL IT to place new work — soft order, or hard wait. Copy this:\n' +
    'guide step \'{"page":"prioritize","task":"<id>","after":"<other-id>"}\'\n' +
    'guide step \'{"page":"depends","task":"<id>","on":["<blocker-id>"]}\'\n' +
    'CREATING OR ENRICHING TASK is also moment to place it among existing open\n' +
    'work — check {"page":"order"} (or quick {"page":"search"}) for open tasks it\n' +
    'should run ahead of or behind, and rank it with {"page":"prioritize","task":"<id>",\n' +
    '"before"/"after"/"first":...} when it should. If ordering alone is not enough —\n' +
    'new/enriched task must NEVER be routed to execution before another task lands, not\n' +
    'just "sooner" — declare it instead: {"page":"depends","task":"<id>","on":\n' +
    '["<blocker-id>"]} keeps whole subtree out of router until every named blocker\n' +
    'is done. Priority is soft "run before/after" case; depends is hard "must not\n' +
    'start before" case — reach for depends whenever priority mark could still be raced\n' +
    'past by something else finishing first. See {"help":"prioritize"} / {"help":"depends"}.',

  'revise':
    "Rewrite task's done-when, body, summary and/or tags — any subset, in one call — WITHOUT\n" +
    'starting it: {"page":"revise","task":"<short-id>","verify":"<done-when>","body":"...",\n' +
    '"summary":"...","tags":["..."]}. Only field(s) you send change; everything else on\n' +
    'task, including its state, is untouched. Omit them all to READ what is stored first —\n' +
    'page prints them and changes nothing. Task must be named: revise never guesses target,\n' +
    'and no other page writes these fields onto task you did not name.\n' +
    'It also takes "acs": ["<AC 1>","<AC 2>"] — acceptance-criteria write path for task that\n' +
    'has NO message behind it (one filed via {"page":"capture"}, which triage\'s acs can never\n' +
    'reach). ACs sent that way are APPENDED and deduped, never replaced, so criteria task was\n' +
    'triaged out of message for survive addition. {"page":"show"} lists them and\n' +
    '{"page":"complete"} checks each one.\n' +
    'AC = ONLY what task is VERIFIED against. Background, how-to-run note (dev server, port),\n' +
    'finding = task NOTE: "ask" body or {"page":"enrich"} — never AC.\n' +
    'Removing one is SEPARATE field, because append-only left wrongly-merged scope\n' +
    'unrecoverable by any supported call: "acDrops": [2,3] drops criteria by 1-based number\n' +
    '{"page":"show"} prints, and is REFUSED until you add "confirm": true — refusal quotes\n' +
    'every criterion it would drop, lists what would remain, and writes nothing. There is no undo\n' +
    "and no page reads task's history, so if wording belongs on ANOTHER task, append it\n" +
    'there FIRST and drop it here second — that is how mis-merge is un-merged. "acDrops" and\n' +
    '"acs" in ONE call are refused: numbers address list as stored.\n' +
    'Appending is also normal mid-work move, not correction: criterion work itself\n' +
    'reveals is added here and then satisfied, never dropped to make completion pass — whole\n' +
    'rule is {"help":"criteria"}.\n' +
    '"body" is task\'s WHOLE multi-paragraph text — reproduction detail every page prints,\n' +
    'stored as its identity — not one-line heading; there is no heading field. It was once named\n' +
    '"title", which is how one-line replacement destroyed ~700-word body: that spelling still\n' +
    'works as deprecated alias, but is warned in receipt, and either spelling is REFUSED\n' +
    'until you add "confirm": true when replacement collapses long stored body. Nothing is\n' +
    'written on that refusal — not body, not fields sent with it.\n' +
    'This is also answer to "does adding AC regenerate title/summary/tags?" — it does NOT,\n' +
    'automatically: tracker cannot judge whether new wording still fits, only agent reading\n' +
    'AC can. Every AC-add site nudges that judgment; revise is where you act on it. Rewriting\n' +
    'title/summary/tags here recomputes task\'s embedding automatically. See {"help":"contract"}.',

  'ops':
    'Available pages (send as {"page":"<name>", ...}):\n' +
    '  work        Show current task context (default)\n' +
    '  start       Start task (or switch via interrupt)\n' +
    '  complete    Finish with evidence + executable check\n' +
    '  split       Decompose into subtasks\n' +
    '  capture     Create task (no trigger message)\n' +
    '  extend      Add one subtask\n' +
    '  interrupt   Pause current, start another\n' +
    '  prioritize  Rank task (and its subtree) above other work\n' +
    '  question    Park / move / revise / settle decision on task\n' +
    "  answer      Record user's answer to question\n" +
    '  state       Set any task state\n' +
    '  reject      Send task back to worker with unmet criteria recorded\n' +
    '  enrich      Append context (dx_notes) — never AC, never title/summary/tags\n' +
    '  show        Read-only: one task by id — body, ACs, notes in append order (READ side\n' +
    '              of enrich; work/state/note/thoughts are NOT reads — see {"help":"show"})\n' +
    "  revise      Correct task's verify/body/summary/tags without starting it\n" +
    '  progress    Log real work-done, for handoff — never plan or claim\n' +
    '  discovery   Log finding\n' +
    '  fulfill     Confirm message is addressed\n' +
    '  search      Semantic search\n' +
    '  retag       Apply tag to tasks\n' +
    '  batch       Apply template of work to multiple targets\n' +
    '  delete      Remove task + subtree\n' +
    '  context     Read shared context table (find finding by its words)\n' +
    '  delete-context Remove one shared-context row (what discovery wrote)\n' +
    '  supersede-context Retire shared-context row newer one replaced (it stays readable)\n' +
    '  correct-context Flag ONE point in shared-context row as corrected (row stays live)\n' +
    '  correct-note Replace text of ONE note on task (addressed by its printed id)\n' +
    '  supersede-note Retire one note into later one (both stay readable, retired is marked)\n' +
    '  delete-note Remove ONE note from task for good (addressed by its printed id)\n' +
    '  questions   Read-only: every open question tracker-wide; resolve question id to its task\n' +
    '  expiring    Read-only: what countdown is about to expire (archived + orphaned rows)\n' +
    '  archive-done Bulk archive done tasks\n' +
    '  chain       Read message context; also message→task provenance (dup-check for "extend X")\n' +
    '  retriage    Re-process message\n' +
    "  thoughts    Agent-only: read Claude's own saved statements\n" +
    'For details: {"help":"<page-name>"}',

  'role':
    'Which pool this worker drains, when triage runs in PARALLEL with execution:\n' +
    '  "role":"triage"  messages only — triage and fulfillment. Never offered task; empty\n' +
    '                   queue means this lane is done, even while tasks are open.\n' +
    '  "role":"task"    tasks only — never held back by unprocessed messages, and empty task\n' +
    '                   pool means this lane is done, even while messages wait. Pick is\n' +
    '                   STARTED for you: this lane never hands out work that is not in-progress.\n' +
    'Send it on every call (it rides in STEP line). No role = serial single-worker\n' +
    'contract: message queue must be drained before any task work is offered.\n' +
    'CLAIM-ON-READ: because task-less "role":"task" call STARTS pick, send it AT MOST ONCE\n' +
    'per intended dispatch — never as read-only probe or double-check, or you claim task with\n' +
    'no worker behind it. Message queue claims on read too: any call that renders triage\n' +
    'page CHECKS THAT MESSAGE OUT, so "role":"triage" and role-less {} are not read-only either.\n' +
    'To read router without claiming anything, add "probe":true — same page, no checkout,\n' +
    'no start. That is what stop gates send when they quote next page back at you.',

  'tags':
    'Tag rules for extract/capture:\n' +
    '  · Tag = reusable TOPIC future tasks share. Never task, id, test name or one-off detail.\n' +
    '  · One or two lowercase words, hyphen between, no digits — "error-handling", "webview".\n' +
    '    New tag of other shape is refused on extract, capture and retag.\n' +
    '  · REUSE existing tags (shown sorted by usage). New when none fit task.\n' +
    '  · Description optional: "tagDescriptions": {"<tag>":"<what it means>"} stores one.\n' +
    '    "showTagDescriptions": true on extract/capture lists tags with their meanings.\n' +
    '  · Test each tag: "Would someone filter by this? Does it distinguish from unrelated?"\n' +
    '  · Avoid: trivial words ("fix","todo","wip"), path snippets, punctuation-only.\n' +
    "  · Zero tags is always OK — don't force one when task is straightforward.\n" +
    '  · Right granularity: not too broad ("code"), not too narrow ("fix-line-42").\n' +
    '  · New tags trigger retag page — agent reviews matching tasks and applies.',
};

/** `{"help":"x_y"}` and `{"help":"X-Y"}` are the same topic — one spelling rule, used by the
 *  lookup and by `helpTopicNames()` so the drift test cannot compare differently-spelt sets. */
function normalizeHelpTopic(topic: string): string {
  return topic.toLowerCase().replace(/_/g, '-');
}

function runHelp(state: StepState): number {
  const topic = state.help ?? '';
  console.log(stepLine({ help: topic || 'all' }));
  console.log('');

  // `pages` resolves to the SAME inventory as `all`: it is the topic three recovery hints already
  // name — `promptError`'s unknown-page and unknown-field branches (the two errors a worker hits
  // most) and `SCHEMA_HELP`'s `/page` entry — and following a hint used to answer `no help topic
  // "pages"`. A hint that cannot be followed is worse than no hint, so the alias exists rather
  // than the three call sites being edited to say `all`.
  if (!topic || topic === 'all' || topic === 'pages') {
    console.log('guide-cli step protocol — pages and their purpose:\n');
    const pages = [
      ['triage', 'Process one unprocessed message, AC-first'],
      ['capture', 'Create task (no trigger message)'],
      ['start', 'Mark task in-progress'],
      ['work', 'Re-render task brief (bare = resume in-progress one)'],
      ['complete', 'Finish task with evidence + executable check'],
      ['fulfillment', 'Confirm message is addressed'],
      ['split', 'Decompose task into subtasks'],
      ['question', 'Park / move / revise / settle decision on task'],
      ['answer', "Record user's answer to question"],
      ['state', 'Set any task state'],
      ['reject', 'Send task back to worker with unmet criteria recorded'],
      ['revise', "Rewrite task's own body/summary/done-when, or append ACs, without starting it"],
      ['interrupt', 'Pause + switch tasks'],
      ['extend', 'Add one subtask'],
      ['enrich', 'Append note'],
      ['note', 'Record something USER asked Claude (inverse of question)'],
      ['show', 'Read-only: one task by id — body, ACs, and every note in append order'],
      ['progress', 'Log real work-done, for handoff'],
      [
        'handoff',
        'Context too large: log your last steps, end this session, continue in fresh one',
      ],
      [
        'moment',
        'Read-only: user rules for task start, progress log, task end (their pages print them)',
      ],
      [
        'lane-rules',
        'Read-only: rules every run of one lane reads alike (harness puts them in its system prompt)',
      ],
      ['defer', 'Wait for a time or a service: task leaves queue until then, you return'],
      [
        'recipe',
        'Read, revise, pin or revert one check operation (how/where checks run); writes pass a trial first',
      ],
      [
        'guides',
        'Read-only: every validation guide (how to exercise each product) + how to keep set',
      ],
      [
        'learn',
        'Record NEW check operation from a finding (e.g. check failed for tool reason); passes a trial first',
      ],
      [
        'parallel',
        'Parallel lanes: read on/off, repair after broken hand-back, record impossible-verdict, edit isolation recipe',
      ],
      [
        'ingest',
        'Pasted docs link or note → trialled recipe proposals; user approves before any is applied',
      ],
      [
        'research',
        'Spawn research run beside your task (only context you hand it), read its answer',
      ],
      ['discovery', 'Log finding'],
      ['delete', 'Remove task + subtree'],
      ['context', 'Read shared context table (find finding by its words)'],
      ['topic', 'Per-tag index of reusable context — file standing rule, read tag back'],
      ['delete-context', 'Remove one shared-context row (what discovery wrote)'],
      ['supersede-context', 'Retire shared-context row newer one replaced (it stays readable)'],
      [
        'correct-context',
        'Flag ONE point in shared-context row as corrected (it stays live, is not demoted)',
      ],
      ['correct-note', "Replace ONE note's text, addressed by id show prints beside it"],
      ['supersede-note', 'Retire one note into later one (both readable, retired is marked)'],
      ['delete-note', 'Remove ONE note from task for good, addressed by id show prints'],
      [
        'retract-answer',
        'Mark WRONG recorded answer retracted, into what replaces it (their words stay readable)',
      ],
      ['link-context', 'Cite EXISTING shared-context row from task (stops its orphan countdown)'],
      [
        'questions',
        'Read-only: every open question tracker-wide; resolve question id to its owning task',
      ],
      ['expiring', 'Read-only: what countdown is about to expire (archived + orphaned rows)'],
      ['skills', 'Read-only: skills by tag, by words, or all — full description + SKILL.md path'],
      ['archive-done', 'Bulk archive done tasks'],
      ['move', 'Reparent task'],
      ['merge', 'Fold duplicate task into one that survives'],
      ['order', 'Read-only: show standing priority order'],
      ['next', 'Read-only: one task router would serve next'],
      ['prioritize', 'Rank task (and its subtree) above other work'],
      ['depends', 'Read what task waits on, or declare that it cannot start until others land'],
      ['reorder', 'Change sibling order'],
      ['group', 'Gather tasks under parent'],
      ['search', 'Semantic search'],
      ['retag', 'Apply tag to tasks (manual; auto-propagation covers new tags)'],
      ['tag-alias', "Read or edit tag's aliases — words filed under that tag instead"],
      ['rename-tag', 'Rename tag, or merge it onto existing one'],
      ['batch', 'Apply template of work to multiple targets'],
      ['tags', 'Tag rules and best practices'],
      ['chain', 'Read message context; also message→task provenance (dup-check for "extend X")'],
      ['retriage', 'Re-process message'],
      ['thoughts', "Agent-only: read Claude's own saved statements"],
      ['criteria', 'Acceptance criteria as spec: written first, appended when discovered'],
      ['contract', 'Task management rules'],
      ['session-status', 'Read-only: is it safe to end session?'],
      [
        'mcp',
        'External services via MCP agents: guide mcp \'{"ask":"...","service":"..."}\' (not step page)',
      ],
    ];
    const nameColumn = Math.max(...pages.map(([name]) => name.length)) + 2;
    for (const [name, desc] of pages) {
      console.log(`  ${name.padEnd(nameColumn)}${desc}`);
    }
    console.log('');
    console.log('For details: {"help":"<page-name>"}  ·  Start: step \'{}\'');
    return 0;
  }

  const normalized = normalizeHelpTopic(topic);
  if (HELP_TOPICS[normalized]) {
    console.log(`Help: ${normalized}\n`);
    console.log(HELP_TOPICS[normalized].replaceAll(CHECK_CWD_TOKEN, checkCwd()));
    console.log('');
    console.log('Further: {"help":"all"} lists every page.');
    return 0;
  }
  if (normalized === 'true') {
    console.log('Send {"help":"all"} to list every page, or {"help":"<page-name>"} for details.');
    return 0;
  }

  return promptError(
    { help: topic },
    `no help topic "${topic}".`,
    'Try: {"help":"all"} to list every page.',
    '{"help":"all"} = list of pages.',
  );
}

// ─── tag helpers (module-level, used by extract/capture inside runTriage and runCapture) ──

/** Render every existing tag sorted by frequency for agent prompt; descriptions only when asked for.
 *  No cap: a tagger reuses only tags it sees (task g96d7ofopdhcl8u5fydl). */
async function renderTagFreq(db: Surreal, withDescriptions = false): Promise<string> {
  const freqs = await tagFrequencies(db);
  const filtered = [...freqs.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  if (filtered.length === 0) return '';
  if (!withDescriptions)
    return `Tags (by usage): ${filtered.map(([t, n]) => `${t}(${n})`).join(', ')}`;
  // One per line with its meaning: a bare name let two taggers read one tag as two subjects.
  const described = await listTagDescriptions(db);
  return [
    'Tags (by usage):',
    ...filtered.map(([t, n]) => `  ${t}(${n}) — ${described[t] ?? '(no description yet)'}`),
  ].join('\n');
}

/** Refuses a task-tagging page (extract, capture, retag) a new tag shaped like one task's label,
 *  not a shared topic (task cumqe5yznfpmkwyfiiav). Undefined = go ahead. */
async function newTaskTagRefused(
  db: Surreal,
  carried: Record<string, unknown>,
  tags: readonly string[],
  help: string,
): Promise<number | undefined> {
  const odd = await taskUniqueNewTags(db, tags);
  if (odd.length === 0) return undefined;
  const { problem, fix } = taskUniqueTagRefusal(odd);
  return promptError(carried, problem, fix, help);
}

interface PropagationMatch {
  tag: string;
  tasks: { shortId: string; title: string; similarity: number }[];
}

/** After task creation, detect new tags, find semantically matching tasks. Returns matches
 * so the caller can redirect to a retag page (agent must decide). Does NOT auto-apply. */
async function offerTagPropagation(
  db: Surreal,
  tags: string[],
  before: Set<string>,
): Promise<PropagationMatch[]> {
  const newTags = tags.filter(t => !before.has(t));
  if (newTags.length === 0) return [];
  const out: PropagationMatch[] = [];
  for (const tag of newTags) {
    const results = await searchTasks(db, tag);
    const matches = results
      .filter(r => !r.task.tags.includes(tag) && r.similarity > 0.35)
      .slice(0, 8);
    if (matches.length === 0) continue;
    out.push({
      tag,
      tasks: matches.map(m => ({
        shortId: shortId(m.task.id),
        title: m.task.title,
        similarity: m.similarity,
      })),
    });
  }
  return out;
}

/** Render a retag page — shows matching tasks and prompts agent to apply the new tag. */
function showRetagPage(matches: PropagationMatch[]): void {
  for (const m of matches) {
    console.log(`New tag "${m.tag}" — ${m.tasks.length} task(s) may match:`);
    for (const t of m.tasks) {
      console.log(`  ${t.shortId} "${orderText(t)}"  (${t.similarity.toFixed(2)})`);
    }
    console.log(stepLine({ page: 'retag', tag: m.tag, tasks: m.tasks.map(t => t.shortId) }));
    console.log('(edit tasks list to select which to tag; send {} to skip propagation)');
    console.log('');
  }
}

// ─── retag (tag propagation) ──────────────────────────────────────────────────

/** `retag` — apply a tag to listed tasks. */
/** `tag-alias` — read or edit one tag's aliases (`tag.aliases`), the words `pickRuleTag` refuses
 *  as new tags and redirects to that tag. Data, so a new alias needs no code change. */
async function runTagAlias(db: Surreal, state: StepState): Promise<number> {
  const help = '{"help":"tag-alias"} = read or edit tag aliases.';
  const name = state.tag?.trim();
  if (!name)
    return promptError(
      { page: 'tag-alias' },
      'no tag given.',
      'Add "tag": "<existing tag>".',
      help,
    );
  const add = (state.add ?? []).map(a => a.trim()).filter(a => a !== '');
  const remove = (state.remove ?? []).map(a => a.trim()).filter(a => a !== '');
  const echo = {
    page: 'tag-alias',
    tag: name,
    ...(add.length ? { add } : {}),
    ...(remove.length ? { remove } : {}),
  };
  if (add.length === 0 && remove.length === 0) {
    const aliases = await aliasesOf(db, name);
    if (aliases === undefined)
      return promptError(
        echo,
        `no tag "${name}".`,
        'Send a tag a task or rule already carries.',
        help,
      );
    console.log(stepLine(echo));
    console.log(
      aliases.length
        ? `"${name}" aliases: ${aliases.map(a => `"${a}"`).join(', ')}.`
        : `"${name}" has no aliases.`,
    );
    return 0;
  }
  const edited = await editTagAliases(db, name, add, remove);
  if ('refused' in edited)
    return promptError(
      echo,
      `${edited.refused} Nothing was written.`,
      'Fix the word and resend.',
      help,
    );
  console.log(stepLine(echo));
  console.log(
    edited.aliases.length
      ? `✓ "${name}" aliases: ${edited.aliases.map(a => `"${a}"`).join(', ')}.`
      : `✓ "${name}" has no aliases.`,
  );
  return 0;
}

/** `rename-tag` — rename one tag, or merge it onto an existing one (`renameTag`). */
async function runRenameTag(db: Surreal, state: StepState): Promise<number> {
  const help = '{"help":"rename-tag"} = rename or merge a tag.';
  const from = state.from?.trim();
  const to = state.to?.trim();
  if (!from || !to)
    return promptError(
      { page: 'rename-tag' },
      'no tag given.',
      'Add "from": "<existing tag>", "to": "<new name>".',
      help,
    );
  const echo = { page: 'rename-tag', from, to };
  const renamed = await renameTag(db, from, to);
  if ('refused' in renamed)
    return promptError(
      echo,
      `${renamed.refused} Nothing was written.`,
      'Fix the name and resend.',
      help,
    );
  console.log(stepLine(echo));
  console.log(
    `✓ ${renamed.merged ? `merged "${from}" into "${to}"` : `renamed "${from}" to "${to}"`}; ` +
      `${renamed.reembedded} task(s) re-embedded.`,
  );
  return 0;
}

async function runRetag(db: Surreal, state: StepState): Promise<number> {
  const tag = state.tag;
  if (!tag || typeof tag !== 'string' || tag.trim() === '') {
    return promptError(
      { page: 'retag' },
      'no tag specified.',
      'Add "tag": "<tag-name>" — tag to apply.',
      '{"help":"retag"} = bulk tag tasks.',
    );
  }
  const taskIds = normalizeList(state.tasks);
  if (taskIds.length === 0) {
    return promptError(
      { page: 'retag', tag },
      'no tasks specified.',
      'Add "tasks": ["id1", "id2", ...] — one or more short IDs.',
      '{"help":"retag"} = bulk tag tasks.',
    );
  }
  const retagRefused = await newTaskTagRefused(
    db,
    { page: 'retag', tag, tasks: taskIds },
    [tag],
    '{"help":"retag"} = bulk tag tasks.',
  );
  if (retagRefused !== undefined) return retagRefused;
  await describeTags(db, state.tagDescriptions ?? {});
  let applied = 0;
  for (const shortId of taskIds) {
    const task = await findTaskByShortId(db, shortId.replace(/^task:/, ''));
    if (!task || task.tags.includes(tag)) continue;
    await updateTaskFields(db, task.id, { tags: [...task.tags, tag] });
    applied++;
  }
  // `retag` DELEGATES onward (triage or the router) and those echo THEIR page, never this one —
  // so this line is placed BEFORE the tail call on purpose: it makes the retag write attributable
  // to `pageOutput(stdout,'retag')` while the delegated page's line stays LAST, which is the one
  // `lastStepState()` reads. Verified 2026-09-06: the delegated echo is still the final STEP line.
  console.log(stepLine({ page: 'retag', tag, tasks: taskIds }));
  console.log(`✓ tag "${tag}" applied to ${applied} task(s).`);
  // Tags just changed, which is one of the four moments the topic index is meant to be searched.
  // Pointed at the FIRST task named: one prompt per task would bury the delegated page below, and
  // the call it hands over carries the id, so retargeting it is an edit of one field.
  const firstRef = taskIds[0]?.replace(/^task:/, '');
  const promptFor = firstRef === undefined ? null : await findTaskByShortId(db, firstRef);
  if (promptFor) for (const line of await topicIndexPromptLines(db, promptFor)) console.log(line);
  console.log('');
  if (state.message) return runTriage(db, state);
  return runRouter(db, state);
}

// ─── batch (template × targets generator) ────────────────────────────────────

/** Generate per-target group tasks with templated subtasks under a batch parent. */
async function generateBatchTasks(
  db: Surreal,
  batchTask: TaskRecord,
  newTargets: string[],
  template: PartDraft[],
): Promise<TaskRecord[]> {
  const created: TaskRecord[] = [];
  const existingChildren = await getChildren(db, batchTask.id);
  const existingNames = new Set(existingChildren.map(c => c.title));

  for (const target of newTargets) {
    if (existingNames.has(target)) continue;
    const groupTask = await insertTask(db, {
      title: target,
      summary: target,
      parent: batchTask.id,
      template: JSON.stringify(template),
    });
    created.push(groupTask);
    for (const part of template) {
      const subTask = await insertTask(db, {
        title: (part.title ?? '').replace(/\{target\}/g, target),
        summary: (part.summary ?? part.title ?? '').replace(/\{target\}/g, target),
        verify: part.verify?.replace(/\{target\}/g, target),
        parent: groupTask.id,
      });
      created.push(subTask);
    }
  }
  return created;
}

/** `batch` — apply a template of subtasks to multiple discovered targets. */
async function runBatch(db: Surreal, state: StepState): Promise<number> {
  const { task, error } = await resolveTask(db, state.task);
  if (!task)
    return promptError(
      { page: 'batch' },
      error ?? 'task not found.',
      'Add "task": "<short-id>" — batch requires target.',
      '{"help":"batch"} = apply template to targets.',
    );
  const sid = shortId(task.id);

  // Load existing template from task record
  const storedTemplate: PartDraft[] = task.template
    ? (JSON.parse(task.template) as PartDraft[])
    : [];
  const template = state.template ?? storedTemplate;
  const targets = state.targets ?? [];

  // Save template if provided fresh
  if (state.template && JSON.stringify(state.template) !== JSON.stringify(storedTemplate)) {
    await updateTaskFields(db, task.id, { template: JSON.stringify(state.template) });
  }

  // Merge and save targets if provided (before confirm)
  if (state.targets && !state.confirm) {
    const merged = [...new Set([...(task.targets ?? []), ...state.targets])];
    await updateTaskFields(db, task.id, { targets: merged });
  }

  if (template.length === 0 && targets.length === 0) {
    console.log(stepLine({ page: 'batch', task: sid }));
    console.log('');
    console.log(
      clampVerdict(`Step: batch — set up batch operation for ${sid} "${orderText(task)}".`),
    );
    console.log(
      'Add "template": [{"title": "...", "verify": "..."}, ...] — work to apply to each target.',
    );
    console.log('Use {target} placeholder in title/verify/summary — it is replaced per target.');
    console.log('Then add "targets": ["A", "B", ...] — discovered target names.');
    console.log('{"help":"batch"} = full docs.');
    return 0;
  }

  if (template.length > 0 && targets.length === 0) {
    console.log(stepLine({ page: 'batch', task: sid, template }));
    console.log('');
    console.log(`Step: batch — ${template.length} template part(s) set. Now add targets.`);
    console.log(
      'Add "targets": ["A", "B", ...] — discovered items this batch will generate work for.',
    );
    if (task.targets && task.targets.length > 0) {
      console.log(`Existing targets: ${task.targets.join(', ')}`);
    }
    return 0;
  }

  if (targets.length > 0 && template.length > 0 && state.confirm !== true) {
    console.log(stepLine({ page: 'batch', task: sid, template, targets }));
    console.log('');
    console.log(
      `Step: batch — ${targets.length} targets × ${template.length} template part(s) = ${targets.length * template.length} tasks.`,
    );
    console.log('Send with "confirm": true to generate.');
    console.log('');
    console.log('Targets:');
    for (const t of targets) console.log(`  ${t}`);
    return 0;
  }

  if (state.confirm) {
    // Determine which targets are new (not yet generated)
    const existingChildren = await getChildren(db, task.id);
    const existingNames = new Set(existingChildren.map(c => c.title));
    const newTargets = targets.filter(t => !existingNames.has(t));

    if (newTargets.length === 0) {
      console.log(stepLine({ page: 'batch', task: sid }));
      console.log('');
      console.log('All targets already generated. Add new targets to generate more.');
      return 0;
    }

    // Use stored template if agent didn't re-send it
    const effectiveTemplate = state.template ?? storedTemplate;
    const generated = await generateBatchTasks(db, task, newTargets, effectiveTemplate);
    console.log(stepLine({ page: 'batch', task: sid }));
    console.log('');
    console.log(
      `✓ batch: ${newTargets.length} new target(s) × ${effectiveTemplate.length} template part(s) = ${generated.length} task(s).`,
    );
    console.log('');
    // Show tree: group tasks with their children
    const groupTasks = generated.filter(g => g.parent?.toString() === task.id.toString());
    for (const g of groupTasks) {
      const subs = generated.filter(s => s.parent?.toString() === g.id.toString());
      console.log(`  ${shortId(g.id)} ${orderText(g)}:`);
      for (const s of subs) console.log(`    ${shortId(s.id)} ${orderText(s)}  [open]`);
    }
    console.log('');
    console.log(
      'Template inherited — recurse via {"page":"batch","task":"<group-id>","targets":["sub-A","sub-B"]}',
    );
    return runRouter(db, state);
  }

  return 0;
}

// ─── dispatch ────────────────────────────────────────────────────────────────

/**
 * How many trailing lines a caller is assumed to read. `| tail -20` is standard practice here,
 * because the echoed payload alone runs to thousands of characters.
 */
const VERDICT_TAIL_WINDOW = 20;

/** The repeated verdict, on ONE line and short enough to read at a glance.
 *
 * The receipt interpolates the task BODY, and bodies on this tracker are routinely multi-paragraph
 * and 2000+ characters (that is what makes the head copy unreadable in the first place), so the
 * repeat is collapsed to a single line and clamped from BOTH ends: the id sits at the front of
 * these lines and the verdict phrase at the back, so clamping only the end - what `clampNotice`
 * does for a message quote - would drop the half the caller came for.
 *
 * `withVerdictTrailer` is not the only caller: `captureTail` and `runComplete` hand-write their own
 * verdict onto their final lines, which SATISFIES the positional rule (the verdict is inside the
 * last twenty lines) while leaving the text unclamped, so the trailer never reaches them and they
 * clamp themselves. Deleting those bespoke tails in favour of the trailer is not equivalent:
 * capture's whole output is nine lines, so the trailer would print nothing at all and the filed
 * receipt would simply vanish (6f4lkcwuxun423smndpz). */
function clampVerdict(line: string): string {
  const flat = line.replace(/\s+/g, ' ').trim();
  return flat.length > 220 ? `${flat.slice(0, 130)} ... ${flat.slice(-70)}` : flat;
}

/**
 * Repeat the page's checkmark verdict on the LAST lines whenever the page kept printing after it.
 *
 * Measured cost of not doing this, three times over: `capture` (fixed by `captureTail`,
 * commit qolmqnys 7b1cb3d4), `complete` (fixed in commit upwxzoru 6419c491 - five workers re-ran it purely to
 * READ their own receipt, and a re-read of complete is a re-WRITE), and `enrich`, where a re-send
 * APPENDS a second dx_notes block, repairable only after the fact (ifcktt4ahbesca2lodz8), so an
 * unreadable receipt turns straight into permanent noise. `start` was still burying its receipt
 * under 69 lines of task briefing when this landed.
 *
 * ONE trailer at the ONE dispatch seam, not a per-page fix: the audit that produced this found the
 * defect on pages nobody had thought about (any triage page that tail-calls `runRouter` prints its
 * verdict and then a whole other task's briefing), so nine bespoke tail-repeats would just leave
 * page ten free to reintroduce it. `console.log` is TEED rather than buffered so output still
 * streams and a page that throws still shows what it printed.
 *
 * A page whose output is already short prints nothing extra - the rule is not "always repeat", it
 * is "the verdict must be inside the last `VERDICT_TAIL_WINDOW` lines".
 */
async function withVerdictTrailer(run: () => Promise<number>): Promise<number> {
  // Physical lines (what `tail` counts) and, per physical line, the whole logical string it came
  // from. Both are needed: a single console.log can carry a multi-paragraph body, so the receipt
  // is ONE call but THIRTY lines - which is the whole reason enrich's receipt was unreadable - and
  // repeating only its first physical line would repeat a fragment cut off mid-sentence.
  const printed: string[] = [];
  const logical: string[] = [];
  const passthrough = console.log;
  console.log = (...args: unknown[]): void => {
    passthrough(...args);
    for (const arg of args) {
      const text = String(arg);
      for (const line of text.split('\n')) {
        printed.push(line);
        logical.push(text);
      }
    }
  };
  let code: number;
  try {
    code = await run();
  } finally {
    console.log = passthrough;
  }
  const lines = printed;
  while (lines.length > 0 && lines[lines.length - 1].trim() === '') {
    lines.pop();
    logical.pop();
  }
  // Receipt lines START with the checkmark. An AC checklist row (`  2. ✓ ...`) contains one but
  // is not a verdict, and repeating that would be worse than repeating nothing.
  let verdict = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].startsWith('✓')) {
      verdict = i;
      break;
    }
  }
  if (verdict >= 0 && lines.length - 1 - verdict >= VERDICT_TAIL_WINDOW) {
    console.log('');
    console.log(clampVerdict(logical[verdict]));
  }
  return code;
}

/**
 * WHO is calling. The session id Claude Code puts in the environment of every process it spawns,
 * which is the finest-grained actor available here: guide-cli is invoked as a one-shot `bash`
 * command and is handed nothing else identifying — no session id in argv, no session id in the
 * payload, and the hooks that DO parse one out of their stdin JSON (`hooks/capture.sh`) never call
 * this code path.
 *
 * That makes the grain the SESSION, not the worker, and this used to claim the opposite. Measured
 * 2026-09-06 from inside a task subagent: `CLAUDE_CODE_SESSION_ID`, `CLAUDE_CODE_CHILD_SESSION`
 * and `CLAUDE_PID` were all identical to the spawning parent's, and `{"page":"writes"}` returned
 * one log carrying starts from five different earlier workers. So a worker, its siblings and the
 * parent that spawned them all write into ONE log, and the page says so rather than implying "me".
 * A subagent IS named — `agent_type`/`agent_id` ride the hook payloads (`hooks/lifecycle.sh`) —
 * but only on stdin JSON the hooks read, never in the environment of this one-shot bash call, so a
 * per-worker grain would have to be plumbed as an explicit `step` field every worker remembers to
 * pass. One a worker can forget degrades silently back to session grain while the page keeps
 * promising per-worker, which is worse than a stated coarse grain.
 *
 * When the variable is unset — the whole test suite, and anything driving guide-cli by hand — every
 * caller collapses into ONE shared log under `UNATTRIBUTED_ACTOR`. That is stated on the page
 * rather than papered over with a synthesised id: an id invented per process would be unaskable
 * (the successor cannot guess it), and one derived from the pid would be wrong for exactly the
 * case that matters, since the dead worker's pid is not the successor's.
 */
function resolveActor(): string {
  const sid = process.env.CLAUDE_CODE_SESSION_ID;
  return sid !== undefined && sid.trim() !== '' ? sid.trim() : UNATTRIBUTED_ACTOR;
}

/** Statement verbs that CHANGE the store. Matched at statement start, never anywhere in the text:
 *  `SELECT … WHERE updated_at < $cutoff` contains "update" and writes nothing. */
const MUTATING_STATEMENT = /^\s*(?:CREATE|UPDATE|UPSERT|DELETE|INSERT|RELATE)\b/i;

/**
 * The statements in one query that would change the store, minus the machinery table.
 *
 * `session_state` is excluded on purpose and this is the line that keeps the log honest. Its rows
 * are the protocol's own scratch space — the split gate stashing the parts it is about to show back
 * (`stashSplitParts`), a counter, and this very log — so counting them as writes would fill the log
 * with entries for calls that GATED instead of landing, which is precisely the "log of attempts"
 * that misled the successor worker in the first place.
 *
 * Splitting on `;` is approximate for a statement carrying a semicolon inside a string literal, and
 * deliberately so: the split can only ever produce a fragment that still begins with the verb, so
 * the classification survives it.
 */
function mutatingStatements(sql: string): string[] {
  return sql
    .split(';')
    .filter(part => MUTATING_STATEMENT.test(part) && !part.includes('session_state'));
}

/** The short id of the first record a CREATE handed back, or `''`. Duck-typed rather than
 *  `instanceof RecordId` because step.ts imports that name as a TYPE only. */
function createdShortId(result: unknown): string {
  for (const perStatement of Array.isArray(result) ? result : []) {
    for (const row of Array.isArray(perStatement) ? perStatement : [perStatement]) {
      if (typeof row !== 'object' || row === null) continue;
      const id = (row as { id?: unknown }).id;
      if (typeof id !== 'object' || id === null) continue;
      if (!('table' in id)) continue;
      const short = (id as { id?: unknown }).id;
      if (typeof short === 'string') return short;
    }
  }
  return '';
}

/**
 * What the router actually did, written back for the write-log seam to read.
 *
 * A routed request decides its page INSIDE the handler, so the seam cannot name it by looking at
 * the request. Filled only on a dispatch that MUTATES — a render leaves it empty so the entry
 * stays honestly `router`.
 */
interface DispatchReport {
  page?: string;
  target?: string;
  /** What the write DID, when page+target cannot say it — see `WriteLogEntry.effect`
   *  (f3s4igjgv20lkld5dcd6). Set via `reportEffect`. */
  effect?: string;
}

/**
 * Set the `effect` clause for the write the CURRENT request is about to land — see
 * `WriteLogEntry.effect`. Call from inside a handler, right before or after the write it
 * describes. A `no-op` outside `withWriteLog` (no in-flight report) rather than throwing: a spec
 * driving a handler directly without the seam should not crash on this.
 */
function reportEffect(effect: string): void {
  if (inFlightReport) inFlightReport.effect = effect;
}

/**
 * The report belonging to the request IN FLIGHT, published here instead of threaded as an argument.
 *
 * `runRouter` is not only reached from the dispatch seam: page handlers tail-call it when their
 * own field is absent (`work` with no task, `retag` once it applied its tags, `batch` once it
 * generated). Those handlers have the fixed `(db, state)` shape of `PAGE_HANDLERS`, so a report
 * passed down as a parameter reached exactly ONE of the ten call sites, and a `work`-with-no-task
 * claim still logged as `work` with a blank target. Widening `PAGE_HANDLERS` to thread a report
 * through forty-odd handlers that never touch one buys nothing this slot does not.
 *
 * Set AND cleared by `withWriteLog`, per request — the objection to module state here was that
 * `step '<a>' '<b>'` shares one process, so a slot nothing reset would attribute the first
 * request's dispatch to the second. `runStep` awaits its requests one at a time (`index.ts`), so
 * clearing it in the same `finally` that writes the entry is enough; `routedAllClear` is the same
 * pattern, reset at `runStep`'s entry.
 */
let inFlightReport: DispatchReport | undefined;

/**
 * Record the write a page LANDED, once, at the one dispatch seam.
 *
 * Instrumented here and not inside the pages for the same reason the verdict trailer is: there are
 * forty-odd handlers and any per-page sprinkle leaves handler forty-one free to be the one that
 * forgets — and the write nobody logged is indistinguishable, to a resuming worker, from the write
 * that never happened. The seam sees every request, so it cannot be bypassed.
 *
 * "Landed" is observed, not declared. The handler is given a `db` whose `query` is watched, and an
 * entry is written only if a mutating statement actually RESOLVED — so a page that renders a gate,
 * refuses on a guard, or dies before committing leaves no trace, while a page that wrote and THEN
 * failed leaves one (the row is in the store either way, which is the fact the caller needs). The
 * entry is appended after the handler returns, never before it runs.
 *
 * The page is named from the REQUEST, which is right for every request that names one — and wrong
 * for a routed one (`step '{}'`, no page), which the seam used to log as `router` with a blank
 * target. That was argued to be harmless because claim-on-read's effect is visible in every
 * listing; it is not, and a resuming worker paid for it: `router` does not say WHICH task it
 * checked out, and the listing that shows one in-progress task cannot say whether THIS worker
 * claimed it. So the router now reports back — it fills a `DispatchReport` only when it really
 * dispatched somewhere else, and the report wins over the request. The report is created HERE,
 * per request, and published in `inFlightReport` for the length of that request: a page that
 * tail-calls `runRouter` itself (`work` with no task, `retag`, `batch`) has no report to hand
 * down, and its claim used to log under the page the caller named with no target at all. The slot
 * is cleared in the same `finally` that writes the entry, because `step '<a>' '<b>'` shares one
 * process.
 *
 * Only a MUTATING dispatch renames the entry. A routed request that merely rendered — the triage
 * page, the pick page — leaves the report untouched and stays honestly `router`.
 */
async function withWriteLog(
  db: Surreal,
  state: StepState,
  run: (db: Surreal) => Promise<number>,
): Promise<number> {
  const report: DispatchReport = {};
  inFlightReport = report;
  let landed = false;
  let created = '';
  const watched = new Proxy(db, {
    get(target, prop, receiver) {
      if (prop !== 'query') {
        const value: unknown = Reflect.get(target, prop, receiver);
        // Bound to the REAL instance: Surreal keeps `#private` state, so a method invoked with the
        // proxy as `this` throws on the first private field it touches.
        return typeof value === 'function'
          ? (value as (...a: unknown[]) => unknown).bind(target)
          : value;
      }
      return async (...args: unknown[]): Promise<unknown> => {
        const sql = typeof args[0] === 'string' ? args[0] : '';
        const mutations = mutatingStatements(sql);
        const result: unknown = await (
          target.query as unknown as (...a: unknown[]) => Promise<unknown>
        )(...args);
        if (mutations.length > 0) {
          landed = true;
          if (created === '' && mutations.some(part => /^\s*CREATE\b/i.test(part)))
            created = createdShortId(result);
        }
        return result;
      };
    },
  });
  try {
    return await run(watched);
  } finally {
    inFlightReport = undefined;
    if (landed) {
      await recordWrite(db, resolveActor(), {
        page: report.page ?? state.page ?? 'router',
        target: report.target ?? state.task ?? state.message ?? state.context ?? created,
        at: new Date().toISOString(),
        ...(report.effect === undefined ? {} : { effect: report.effect }),
      });
    }
  }
}

// `extract`/`link` are NOT here: they are values of the `triage` FIELD, and `runTriage` never reads
// `page`, so accepting them as pages re-printed the triage page and wrote nothing (task
// f0nb5m3t0vhsbke0jpu3). They fall to the unknown-page refusal, which names the working shape.
const TRIAGE_PAGES = new Set(['no-work', 'triage']);
const TRIAGE_VERDICTS = new Set(['extract', 'link']);
/** Pages that really read `message`/`triage` — everywhere else those fields are a typo. */
const MESSAGE_FIELD_PAGES = new Set([
  ...TRIAGE_PAGES,
  'chain',
  'fulfillment',
  'retriage',
  'move-folder',
]);
const PAGE_HANDLERS: Record<string, (db: Surreal, state: StepState) => Promise<number>> = {
  'chain': runChain,
  'retriage': runRetriage,
  'capture': runCapture,
  'start': runStart,
  'work': runWork,
  'split': runSplit,
  'complete': runComplete,
  'fulfillment': runFulfillment,
  'answer': runAnswer,
  'question': runQuestion,
  'note': runNote,
  'discovery': runDiscovery,
  'state': runState,
  'reject': runReject,
  'session-status': runSessionStatus,
  'next': runNext,
  'extend': runExtend,
  'enrich': runEnrich,
  'show': runShow,
  'writes': runWrites,
  'progress': runProgress,
  'park': runPark,
  'findings': runFindings,
  'inbox': runInbox,
  'handoff': runHandoff,
  'moment': runMoment,
  'lane-rules': runLaneRules,
  'defer': runDefer,
  'recipe': (db: Surreal, st: StepState) => runRecipePage(db, stepProjectRoot(), st),
  'learn': (db: Surreal, st: StepState) => runLearnPage(db, stepProjectRoot(), st),
  'guides': (db: Surreal) => runGuidesPage(db, stepProjectRoot()),
  'parallel': (_db: Surreal, st: StepState) =>
    Promise.resolve(runParallelPage(stepProjectRoot(), st as ParallelPageInput)),
  'ingest': (db: Surreal, st: StepState) => runIngestPage(db, stepProjectRoot(), st),
  'research': runResearch,
  'ac': runAc,
  'revise': runRevise,
  'delete': runDelete,
  'delete-context': runDeleteContext,
  'supersede-context': runSupersedeContext,
  'correct-context': runCorrectContext,
  'correct-note': runCorrectNote,
  'supersede-note': runSupersedeNote,
  'delete-note': runDeleteNote,
  'retract-answer': runRetractAnswer,
  'link-context': runLinkContext,
  'context': runContext,
  'topic': runTopic,
  'questions': runQuestions,
  'expiring': runExpiring,
  'skills': runSkills,
  'archive-done': runArchiveDone,
  'interrupt': runInterrupt,
  'move': runMove,
  'move-folder': runMoveFolder,
  'merge': runMerge,
  'group': runGroup,
  'order': runOrder,
  'prioritize': runPrioritize,
  'depends': runDepends,
  'reorder': runReorder,
  'search': runSearch,
  'retag': runRetag,
  'tag-alias': runTagAlias,
  'rename-tag': runRenameTag,
  'batch': runBatch,
  'thoughts': runThoughts,
};

/** Every page the router ACCEPTS: the runners, the triage spellings, and the two the router
 *  answers itself. Same inventory the unknown-page error prints, plus `entry`/`all-clear` which
 *  that error omits but the guard above lets through — both are reachable, so both need help. */
export function registeredPages(): string[] {
  return [...TRIAGE_PAGES, ...Object.keys(PAGE_HANDLERS), 'entry', 'all-clear'];
}

/** The help topics that exist, normalised the way `{"help":"<topic>"}` looks them up. Paired with
 *  `registeredPages()` by the "every page has a help topic" test in `step.test.ts`: adding a page
 *  without prose turns that test red instead of dead-ending a worker on `no help topic`. */
export function helpTopicNames(): string[] {
  return Object.keys(HELP_TOPICS).map(normalizeHelpTopic);
}

/** Every field name any page claims in `PAGE_FIELDS`, deduped. Paired with `schemaFieldNames()`
 *  by the "every page field is declared in the schema" test in `step.test.ts`: the two lists are
 *  independent and a field must be in BOTH, so listing one without the other turns that test red
 *  instead of refusing the call with an error that calls the refused field valid. */
export function pageFieldNames(): string[] {
  return [...new Set(Object.values(PAGE_FIELDS).flatMap(fields => fields as readonly string[]))];
}

/** The fields `StepSchema` declares — the gate that refuses everything else. */
export function schemaFieldNames(): string[] {
  return Object.keys(StepSchema.properties);
}

/** Every leaf field of a step request that carries STRING text: the flat schema's own string
 *  fields (including string arrays and unions) plus the string fields of the nested drafts
 *  (`$AcCheck`, `$PartDraft`, `$GapDraft`, ...). Paired with `PROSE_FIELDS`/`NON_PROSE_FIELDS` by
 *  the "every string field is classified" test in `correct-note.test.ts`: a new field must be
 *  called prose (and is then guarded against the escaped paragraph break automatically) or called
 *  not-prose deliberately, so the guard cannot be outrun by a field added later. */
export function stringFieldNames(): string[] {
  const names = new Set<string>();
  const walk = (schema: Record<string, unknown>, name: string): void => {
    const type = schema['type'];
    const variants = schema['anyOf'];
    if (type === 'string') names.add(name);
    else if (type === 'array') walk((schema['items'] ?? {}) as Record<string, unknown>, name);
    else if (type === 'object')
      for (const [leaf, sub] of Object.entries(
        (schema['properties'] ?? {}) as Record<string, Record<string, unknown>>,
      ))
        walk(sub, leaf);
    else if (Array.isArray(variants))
      for (const variant of variants as Record<string, unknown>[]) walk(variant, name);
  };
  for (const [name, schema] of Object.entries(
    StepSchema.properties as unknown as Record<string, Record<string, unknown>>,
  ))
    walk(schema, name);
  return [...names];
}

/** The classified halves `stringFieldNames()` is checked against — prose is guarded, the rest is
 *  ids, selectors and the two exemptions named on `NON_PROSE_FIELDS`. */
export function proseFieldNames(): string[] {
  return [...PROSE_FIELDS];
}

export function nonProseFieldNames(): string[] {
  return [...NON_PROSE_FIELDS];
}

/** Router + walker. Returns the process exit code (0 = rendered/committed, 1 = protocol error). */
/** Set by the all-clear branch of the router — signals the CLI's takeover tail (index.ts) that
 * this folder has no work left, so child folders may be probed for takeable work. */
export let routedAllClear = false;

/**
 * `source` is the argv door's own verdict on where `rawArg` came from (index.ts passes
 * `resolveArgvRequests(...).kind` straight through). Only the invalid-JSON refusal reads it, and
 * only for `stdin`: a payload that ARRIVED on stdin was never touched by a shell, so telling its
 * sender to "re-send it on stdin" is a no-op - measured 2026-09-06 (e20420nem7dn0im8n59w), the
 * whole wasted round trip. Nothing else in the router may branch on it; `runStep` itself cannot
 * observe the door, which is exactly why the door has to say.
 */
/** The raw payload of the step being served — what a queued slow check replays once judged. */
let currentRawStep: string | undefined;
let judging = false;

/**
 * THE SLOW-CHECK JUDGE. Runs at every tracker call, so any harness process that reaches the
 * tracker drives it, and a restart loses nothing: the queue is on disk. A pass replays the stored
 * complete (it takes the pinned result); a failure is retried once in the same pinned copy; a
 * second failure reopens the task with the output in its log. A run whose process died is started
 * again. Until a verdict the task stays deferred, so whatever depends on it stays gated.
 */
export async function judgeSlowChecks(db: Surreal): Promise<void> {
  if (judging) return;
  judging = true;
  const saved = currentRawStep;
  try {
    const root = stepProjectRoot();
    for (const p of pendingSlowChecks(root)) {
      if (p.status === 'running') continue;
      if (p.status === 'lost') {
        relaunchSlowCheck(p, false);
        continue;
      }
      if (p.status === 'failed' && p.job.attempts < 2) {
        relaunchSlowCheck(p, true);
        continue;
      }
      const id = new RecordId('task', p.job.task.replace(/^task:/, ''));
      const task = await getTask(db, id);
      if (!task) {
        settleSlowCheck(p, true);
        continue;
      }
      if (p.status === 'passed') {
        settleSlowCheck(p, false);
        await updateTaskFields(db, id, {
          state: 'in_progress',
          deferred_until: undefined,
          deferred_on: undefined,
          deferred_reason: undefined,
        });
        await appendWorkLog(
          db,
          id,
          `[${new Date().toISOString()}] [slow check] passed in pinned snapshot: ${p.job.cmd}`,
        );
        currentRawStep = p.job.payload;
        await runStep(db, p.job.payload);
        continue;
      }
      settleSlowCheck(p, true);
      await resumeTask(db, id, `slow check failed twice in pinned snapshot: ${p.job.cmd}`);
      await appendWorkLog(
        db,
        id,
        `[${new Date().toISOString()}] [slow check] FAILED twice (exit ${p.run?.exitCode ?? '?'}): ${p.job.cmd}\noutput:\n${clampOutput(p.run?.output ?? '')}`,
      );
    }
  } finally {
    currentRawStep = saved;
    judging = false;
  }
}

export async function runStep(
  db: Surreal,
  rawArg: string | undefined,
  source: ArgvKind = ArgvKind.requests,
): Promise<number> {
  routedAllClear = false;
  obstaclePromptPrinted = false;
  await judgeSlowChecks(db);
  currentRawStep = rawArg;
  let state: StepState;
  try {
    state = rawArg === undefined || rawArg.trim() === '' ? {} : (JSON.parse(rawArg) as StepState);
  } catch {
    // The diagnosis has to match the INPUT SOURCE, and it used not to. Three shapes, three
    // answers (e20420nem7dn0im8n59w):
    //   - SEVERAL concatenated JSON objects: nothing was mangled, the caller batched two payloads
    //     into one heredoc. Name the count instead of blaming quoting.
    //   - arrived on STDIN: no shell quoting layer exists there, so "re-send it on stdin" is a
    //     no-op — measured, that is exactly the round trip that got wasted.
    //   - arrived on ARGV and looks like an object: shell damage is the likely cause (inside
    //     double quotes the shell command-substitutes backticks — measured 2026-09-04, it printed
    //     `Nothing: command not found` and even STARTED a stray `vp check`), so the cure is the
    //     split-argv one (aqxhe6xf7auieh6ke042): stdin.
    // In every case the refusal ECHOES what it received. The filing says that alone would have
    // identified all four recorded triggers instantly, and it costs one line.
    const raw = rawArg ?? '';
    const looksLikeObject = raw.includes('{');
    const objects = concatenatedJsonCount(raw);
    const fromStdin = source === ArgvKind.stdin;
    const where = fromStdin ? 'stdin' : 'the argument';
    const fix =
      objects >= 2
        ? `${where} held ${objects} JSON objects — guide-cli takes ONE payload per call, and this is not quoting damage. Send first object alone, read response, then send next.`
        : looksLikeObject && fromStdin
          ? 'this payload ARRIVED on stdin, where no shell quoting applies — nothing mangled it, so text itself is malformed ' +
            '(trailing comma, unescaped quote, a `\\` escape JSON does not define, or two objects run together). ' +
            'Rebuild it with python `json.dumps` and send it on stdin again; re-sending it same way will fail same way.'
          : looksLikeObject
            ? 'if payload held BACKTICKS or apostrophes, your SHELL mangled it before guide-cli saw ' +
              'it (backticks are command-substituted and can even RUN; apostrophes split argument) ' +
              '— re-send it on stdin, unquoted: `guide step - < payload.json`. Otherwise start with: ' +
              "step '{}' — every response's STEP line is template for your next call."
            : "Start with: step '{}' — every response's STEP line is template for your next call.";
    return promptError(
      { page: 'entry' },
      `request is not valid JSON.\n  Received on ${fromStdin ? 'stdin' : 'argv'}: ${echoReceived(raw)}`,
      fix,
      '{"help":"entry"} = JSON format.',
    );
  }
  const validated = validateStepRequest(state);
  if (!('state' in validated)) {
    return promptError(
      { ...state },
      validated.error,
      validated.fix,
      validated.help,
      'example' in validated ? validated.example : undefined,
    );
  }
  state = validated.state as StepState;

  // `fromUser` is DERIVED from the process, never trusted from the payload. USER RULING,
  // 2026-09-28: nobody may pretend to be the user, and the possibility must not exist. The flag
  // used to be self-declared: the supervisor sent it to force its handoffs through, so a worker
  // read them as "THE USER added context" and obeyed a wrong one (djlehjju7wyvhe0whb3i). Only the
  // extension host's in-process call can name the user (runtime.ts `call`); an agent's CLI process
  // is always `agent`.
  if (state.fromUser === true && CLI.caller !== 'user') {
    return promptError(
      { ...state, fromUser: undefined },
      `"fromUser" is refused: this call comes from ${CLI.caller === 'agent' ? 'an agent' : `the ${CLI.caller}`}, not user.`,
      'Only user\'s own dashboard speaks as user. Drop "fromUser"; if change needs user, ask them with {"page":"question"}.',
    );
  }
  if (CLI.caller === 'user') state.fromUser = true;

  // A RECORD-PREFIXED message id is the same id. Harness briefs print message ids as `msg:<id>`
  // and the db prints them as `message:<id>`, so both forms arrive here verbatim — and the triage
  // page compares the pin to the bare head sid (`runTriage`), which no prefixed form can ever
  // equal. Measured 2026-09-16 (task mmaklspqpjb4auw8b2iv): pinning the HEAD as
  // `{"page":"triage","message":"message:<head>"}` fell into the off-head answer, which resolves
  // the prefix happily via `findMessageByShortId` and printed a page that named the same id as
  // the head AND as #1-of-6 still waiting for it — a fix line telling the reader to finish msg:X
  // so that msg:X can become the head. Stripping on INPUT (not at that one comparison) is what
  // makes the two forms interchangeable on every page that reads `message`.
  if (state.message !== undefined) state.message = state.message.replace(/^(message|msg):/, '');

  const page = state.page;
  // A request that ASKS FOR HELP gets help, whatever it named as its page. `help` is not a page,
  // so `{"page":"help","help":"note"}` — the natural probe after a refusal — used to fall into the
  // unknown-page guard below and answer with the 42-page list, which reads as if help does not
  // exist at all (task 7wicrt9oolgg460evd71). Dispatching first costs nothing: for every page that
  // DOES exist the behaviour is unchanged (help already won there), and a bare `{"page":"help"}`
  // with no topic is still an unknown page.
  if (state.help !== undefined) return runHelp(state);
  if (
    page !== undefined &&
    !TRIAGE_PAGES.has(page) &&
    !(page in PAGE_HANDLERS) &&
    page !== 'all-clear' &&
    page !== 'work' &&
    page !== 'entry'
  ) {
    return promptError(
      { ...state },
      `unknown page "${page}".`,
      `Pages: ${[...TRIAGE_PAGES, ...Object.keys(PAGE_HANDLERS)].join(', ')} — or send '{}' to be routed.`,
      '{"help":"pages"} = page reference.',
      TRIAGE_VERDICTS.has(page)
        ? `"${page}" is a triage verdict, not a page — send it as the "triage" field: {"page":"triage","message":"<id>","ac":<N>,"triage":"${page}",...} · {"help":"${page}"} = its fields.`
        : undefined,
    );
  }

  // A field the NAMED page does not accept is a TYPO, not a lane violation. `message` and
  // `triage` are valid fields of the flat step schema, so the unknown-field validator above
  // cannot reject them the way it rejects e.g. `{"page":"search","q":...}` — but on a page like
  // `capture` (which wants "ask"/"verify"/"summary") they are still simply wrong. The lane guard
  // below keys off those two field names, so it used to answer a misspelt capture with "this is
  // triage work", sending the caller off to find a triage worker it never needed. Name the field
  // first; only a request that could really be triage reaches the lane guard.
  if (page !== undefined && !MESSAGE_FIELD_PAGES.has(page)) {
    const stray =
      state.message !== undefined ? 'message' : state.triage !== undefined ? 'triage' : undefined;
    if (stray !== undefined) {
      return promptError(
        { page },
        `"${stray}" is not field of page "${page}".`,
        `Remove it — "${stray}" belongs to triage pages. See what "${page}" accepts.` +
          (stray === 'message'
            ? ' To READ message: {"page":"chain","message":"<id>","depth":0}.'
            : ''),
        `{"help":"${page}"} = this page's fields.`,
        pageExample(page),
      );
    }
  }
  // Lane guard: message->task extraction, AC resolution, and the fulfilled verdict are TRIAGE
  // work. `runRouter` already keeps a `"role":"task"` worker off these pages when it is choosing
  // where to route an empty request, but that guard lived ONLY there — a worker naming the page
  // explicitly (or carrying a stray "message"/"triage" field forward from a copied STEP line)
  // reached `runTriage`/`runFulfillment` directly, regression of the already-fixed nlp3i3m8
  // (complete's fulfillment fall-through). Refuse it here too, at the one seam every request
  // passes through, so no page can be reached in the wrong lane no matter how it is addressed.
  if (
    state.role === 'task' &&
    (page === 'fulfillment' ||
      (page !== undefined && TRIAGE_PAGES.has(page)) ||
      state.triage !== undefined ||
      state.message !== undefined)
  ) {
    return promptError(
      { role: 'task' },
      'this is triage work (message → task extraction, AC resolution, fulfillment verdict) — task lane must not perform it.',
      'Report this back; parent spawns triage lane for it. Send {"role":"task"} to resume task work.',
      '{"help":"role"} = lane contract.',
    );
  }
  // Field ownership: a field that is valid for ANOTHER page used to pass the shared schema, be
  // ignored by this runner, and then disappear from the STEP echo the caller is told to re-send —
  // see `validatePageFields`. Checked here, at the one seam every request passes, so no page can
  // quietly swallow another page's input; the echo below carries the offending field back.
  // A user call's `fromUser` is stamped by this function above, not sent, so it is no field to
  // own: checking it refused every user call to a page that never lists it — the dashboard's
  // Wake button on `defer` (msg h49ztnjpqvpr2mmuglrs).
  const ownership = validatePageFields(
    CLI.caller === 'user' ? { ...state, fromUser: undefined } : state,
  );
  if (ownership)
    return promptError(
      { ...state },
      ownership.error,
      ownership.fix,
      ownership.help,
      ownership.example,
    );
  // Escaped paragraph breaks, at that SAME seam. A paragraph break that did not survive JSON
  // escaping arrives as the two characters backslash-n twice, and once stored there is no edit
  // affordance for most of what it lands in: eight mangled `dx_notes` blocks had to be repaired
  // by hand (ifcktt4ahbesca2lodz8) — six of them `Verified:` stamps built out of `complete`'s
  // `evidence`, one an ask pasted through `capture` (82ac5nnvbctbd7v0ko2p). Guarding the three
  // known write paths one call site at a time left `capture`'s ask, `question`'s ask, the ACs and
  // the per-AC `checked`/`result` lines open, so the check moved here, where every request passes
  // and no page can be added around it. Refused before any page runs, so a quoting slip never
  // costs a suite run.
  for (const { field, label, text } of proseValues(state)) {
    if (hasEscapedProseBreakOn(page, field, text))
      return escapedBreakRefusal(page ?? 'entry', state.task, label);
  }
  // The one seam every RENDERING request passes through, and so the one place the verdict trailer
  // is applied (`withVerdictTrailer`) and the one place a landed write is logged (`withWriteLog`).
  // The prompt errors above are three lines long and need neither.
  return await withVerdictTrailer(() =>
    withWriteLog(db, state, scoped => {
      if (page !== undefined && page in PAGE_HANDLERS) return PAGE_HANDLERS[page](scoped, state);
      // Triage intent: an explicit triage page, a triage verdict, or a pinned message.
      if (
        (page !== undefined && TRIAGE_PAGES.has(page)) ||
        state.triage !== undefined ||
        state.message !== undefined
      ) {
        return runTriage(scoped, state);
      }
      return runRouter(scoped, state);
    }),
  );
}
