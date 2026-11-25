import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'path';
import * as vscode from 'vscode';
import type { SilenceReport, SilenceRuling } from './agent-runtime.ts';
import { HOST_BOOT_BUDGET_MS } from '../shared/boot-budget.ts';
import { UNREAD_COUNTS } from '../shared/empty-board.ts';
import {
  type BoardAgent,
  type BoardCounts,
  type BoardOwnership,
  type BoardSnapshot,
  type BoardTask,
  type ChainStepView,
  type DiscoveredAccount,
  type FolderTab,
  type HostMessage,
  LanePhase,
  type LaneState,
  type ParallelView,
  type LaneSupervision,
  type ModelChoice,
  NotificationKind,
  type NotificationSettings,
  type AgentExtras,
  type CaptureAttachment,
  type PluginEntry,
  type SkillEntry,
  Ownership,
  type Profile,
  type TrackerRootOption,
  type LaneRole,
  type WebviewIntent,
  type WorkerRole,
} from '../shared/protocol.ts';
import {
  attachmentsForMessage,
  attachmentsForTask,
  attachmentBySid,
  answerWords,
  attachToAnswer,
  attachToTask,
  cliInvocation,
  contextWords,
  describeAttachment,
} from '../tracker/db/attachments.ts';
import { openedConnection } from '../tracker/db/daemon.ts';
import { slowCheckRows } from '../tracker/checkspace.ts';
import { controlLiveRun, listLiveRuns } from '../tracker/stuck-control.ts';
import { stuckControlDir } from './stuck-control-env.ts';
import {
  clearStopRequest,
  createGuideDir,
  guideDirPath,
  hasGuideDir,
  requestStop,
  setGuideDirCreation,
  stopRequested,
} from '../tracker/db/guide-dir.ts';
import { captureGuidance } from '../tracker/db/messages.ts';
import { findNoteById } from '../tracker/db/notes.ts';
import {
  msOf,
  shortId,
  type AttachmentRecord,
  type MessageRecord,
  type TaskRecord,
} from '../tracker/db/schema.ts';
import {
  completeTask,
  findQuestionById,
  appendWorkLog,
  findTaskByShortId,
  listDeferred,
  listTasksAwaitingValidation,
  readWorkLogHistory,
  updateTaskFields,
} from '../tracker/db/tasks.ts';
import { registerModelEmbedder } from '../tracker/embed-model.ts';
import { exclusiveHold } from '../tracker/exclusive.ts';
import { MCP_SOCKET_ENV, serveRequests } from '../tracker/mcp-broker.ts';
import { accountDirName, addedAccountDir } from './accounts.ts';
import {
  activityHistoryPage,
  HISTORY_PAGE,
  HISTORY_TASK_CAP,
  resetActivityHistory,
} from './activity-history.ts';
import { type ActivityFeed, createActivityFeed, type FeedPhase } from './activity.ts';
import { type AdoptedWorkers, createAdoptedWorkers } from './adopted-workers.ts';
import { withLiveAgents } from './agents-repaint.ts';
import { scanExtras } from './agent-extras.ts';
import { brokerSpec } from './agent-runtime.ts';
import { noteWorkerActivity, pidAlive } from './agent-runtime.ts';
import {
  applyWorkerUpdate,
  harnessHeldTasks,
  liveAgents,
  noteTrackerWrite,
  onAgentsChanged,
  resetAgents,
  shortTaskId,
} from './agents.ts';
import { resolveAssignments } from './assignments.ts';
import { type AuthStatus, AuthStatusCache } from './auth-status.ts';
import {
  type AgentBackend,
  BACKENDS,
  backendBin,
  backendFor,
  backendOf,
  findBin,
  setConfiguredBins,
} from './backends/index.ts';
import { boardReadDelta, type BoardReadFacts, frameDelta } from './board-diagnostics.ts';
import { createFrameSender, type FrameSender } from './board-frames.ts';
import {
  type AnsweredNote,
  captureWords,
  followUpWords,
  taskFromNoteWords,
} from './capture-intent.ts';
import { cachedFor } from './config-cache.ts';
import { type EditorSelection, selectionView, withEditorSelection } from './editor-selection.ts';
import { FindingLedger } from './finding-ledger.ts';
import { findingsActivity, type FindingsIntent, findingsPayload } from './findings-intent.ts';
import { failedBoard, mayPaint, onFolderWrite, preloadFolders, switchBoard } from './folder-board.ts';
import { fileCapture } from './folder-capture.ts';
import { editorFileFor, readLocalImage } from './local-image.ts';
import {
  claim as claimFolder,
  hostIsAlive,
  liveWorkersOfHost,
  step as ownershipStep,
  isReloadOf,
  readOwner,
  release as releaseOwnership,
  thisWindow,
  writeOwner,
} from './folder-ownership.ts';
import {
  ACTIVE_TAB_KEY,
  AddOutcome,
  FolderTabs,
  folderName,
  type TabStatus,
} from './folder-tabs.ts';
import {
  addGuidanceRule,
  editGuidance,
  readGuidanceEntries,
  regenerateGuidanceFrom,
  renameGuidanceTag,
  removeGuidancePayload,
} from './guidance-intent.ts';
import {
  type BoardWatch,
  connectGuide,
  disposeGuide,
  getBoardData,
  getBoardTask,
  getFinishedTasks,
  GuideError,
  observeGuideConnection,
  runGuide,
  setGuideRuntime,
  watchBoard,
} from './guide.ts';
import { type HarnessContext, type WorkerAssignment, type WorkerResult, type WorkerUpdate } from './harness.ts';
import { runAdoptedWorker, runWorker } from './harness.ts';
import { type AgentRun, makeResolutionReviewer, makeWeaver } from './weave-review.ts';
import { parallelStatus } from '../engine/parallel-guard.ts';
import { findingContext } from './finding-worker.ts';
import { startHeartbeat } from './host-heartbeat.ts';
import { inboxActivity, type InboxIntent, inboxPayload } from './inbox-intent.ts';
import { intentFailureMessage, TaskNotFound } from './intent-failure.ts';
import { intentListener } from './intent-listener.ts';
import {
  classifyJudgeRefusal,
  judgeRunError,
  type JudgeRunError,
  noteJudgeFailed,
  noteJudgeSucceeded,
  rememberedJudgeRefusals,
} from './judge-audit.ts';
import { stepsFor } from './lane-chains.ts';
import { appendLogLine, logFilePath, setLogFileRoot } from './log-file.ts';
import { McpHub, type HubStep } from './mcp-hub.ts';
import {
  detectVisionRefusal,
  forgetIncapability,
  modelCan,
  rememberIncapability,
} from './model-capability.ts';
import {
  clearModelRefusals,
  countModelRefusal,
  detectModelRefusal,
  type ModelRefusal,
  modelRefusalAdvice,
  modelRefusalLine,
  REFUSALS_BEFORE_THE_JUDGE,
} from './model-refusal.ts';
import {
  clearServerErrors,
  countServerError,
  modelUnavailable,
  runServerError,
  SERVER_ERRORS_BEFORE_THE_PAUSE,
  serverErrorLine,
  unavailableTaskNote,
} from './server-error.ts';
import { clearOverloads, overloadLine, readOverload } from './api-overload.ts';
import { networkLine, offlineSince, readNetwork } from './network-down.ts';
import {
  ensureModelsDiscovery,
  modelsFor,
  modelsLoading,
  restoreModelCache,
} from './model-roster.ts';
import {
  type NotificationFacts,
  type NotificationSource,
  noticesFor,
  notificationFacts,
  otherFolderNotice,
} from './notifications.ts';
import { LEGACY_PAUSED_KEY, ownershipSwitch, pausedAtActivation } from './paused-default.ts';
import { type AgentChoice, setAgentChoice, setKnownSkills, skillsOnFor } from './plugins.ts';
import { builtinDescriber, cliVersion, describeRuns, syncSkillCatalog, tagInput } from './skill-tags.ts';
import {
  activeProfile,
  ALL_ROLES,
  configuredBins,
  createAccountDir,
  deleteProfile,
  discoverAccounts,
  invalidateAccounts,
  loadDisabledProfiles,
  loadLaneChains,
  loadObservedIncapable,
  loadProfileOffUntil,
  loadProfiles,
  migrateLaneChainsOnce,
  moveLaneStep,
  onAccountsChanged,
  pruneExpiredOffSwitches,
  refreshAccounts,
  removeLaneStep,
  setActiveProfile,
  saveObservedIncapable,
  setLaneStep,
  setProfileEnabled,
  setBackendBin,
  useAccount,
} from './profiles.ts';
import {
  countSameWay,
  endedWay,
  SAME_WAY_EXITS_BEFORE_THE_USER,
  sameWayQuestion,
  type SameWayStreaks,
} from './same-way-exits.ts';
import {
  chainTrace,
  detectSessionLimit,
  limitHold,
  limitHolds,
  limitWakeNews,
  limitInStdout,
  limitViews,
  nextSwitchBackOn,
  noteSessionLimit,
  outrankingPick,
  persistSessionLimits,
  pickFor,
  retrySessionLimit,
  type LimitHold,
  type SessionLimit,
  sessionLimitAdvice,
  sessionLimitLine,
  traceStillRunning,
} from './session-limit.ts';
import { createSnapshotPusher } from './snapshot-pusher.ts';
import { staleSpawnEnvHold } from './stale-window.ts';
import { ownTime, startupBegin, startupEnd, startupMark } from './startup-timing.ts';
import { type ParkRepeat, releaseStrandedTasks } from './stranded-tasks.ts';
import { reapDeadRunLedgers, reapStrandedScratchDaemons } from './run-descendants.ts';
import {
  descendantsOf,
  type ExitFacts,
  judgeRunner,
  type JudgeTracker,
  lockedOutReply,
  ruleOnExit,
  type SplitPart,
  stopJudges,
  reapOrphanedJudges,
  subjectTask,
  superviseSilence,
  type SupervisorVerdict,
  transcriptHints,
  transcriptStore,
} from './supervisor.ts';
import {
  createTaskSupervisor,
  spawnFor,
  TaskSpawn,
  type TaskSupervisor,
} from './task-supervisor.ts';
import { enumerateRoots, fsScanIo, relationOf, resolveRootChoice } from './tracker-roots.ts';
import { createTriageSupervisor, TriageSpawn, type TriageSupervisor } from './triage-supervisor.ts';
import {
  createValidateSupervisor,
  ValidateSpawn,
  type ValidateSupervisor,
} from './validate-supervisor.ts';
import { describeVerdict } from './validate-verdict.ts';
import { needsEyes, visionGate, VISION_HOLD_SUMMARY, type VisionGate } from './vision-gate.ts';
import {
  visionDoneLine,
  visionRunLine,
  visionRunPrompt,
  type VisionContext,
} from './vision-run.ts';
import { visionRunner } from './vision-runner.ts';
import { researchCommand, ResearchRuns } from './research-runner.ts';
import type { ResearchRecord } from '../tracker/db/schema.ts';
import {
  type AdoptedClaim,
  adoptForeignWorkers,
  aliveClaims,
  loadClaims,
  inRoot,
  hostStateDir,
  INSTANCE_ID,
  judgeRegistryPath,
  processSnapshot,
  type ReapDeps,
  reapForeignWorkers,
  reapOnReload,
  registryPath,
  stopAllWorkers,
  stopWorkersAfterCommand,
  stopWorkersFor,
  type WorkerClaim,
  workersElsewhere,
  runLedgerDir,
} from './worker-registry.ts';
import { loadHold, readLoad } from './load-gate.ts';
import { recordedSession } from './worker-sessions.ts';
import { TaskRuns, type TaskRun } from './task-runs.ts';
import type { Surreal } from 'surrealdb';
import { editRecipeByTrial, recipeChangeRequest, readAutoRevisions, readRecipes, revertRecipeTo, setRecipePin } from './recipes-intent.ts';

/** The single webview board. Only one at a time; reusing a panel avoids a fresh Vue boot each open. */
let panel: undefined | vscode.WebviewPanel;

/** The activity-bar `progressHarness.board` view, when open. Shares the same Vue shell as `panel`. */
let boardView: undefined | vscode.WebviewView;

/**
 * Task ids a PREVIOUS extension host's workers were holding, collected from the worker registry at
 * activation and cleared by `releaseStrandedHolds` on the first attach. Those workers are dead or
 * were just reaped, so the `in_progress` rows they left are claims by nobody.
 */
let strandedSubjects: string[] = [];

/**
 * Workers a PREVIOUS extension host left running that this host took over at activation (see
 * `adoptForeignWorkers`), already re-claimed under this host and watched from activation on — see
 * `adopted-workers.ts`. Their tasks stay `in_progress`; the lanes pick them up from here.
 */
let adoptedWorkers: AdoptedWorkers | undefined;
/** Set once activation has adopted the previous window's workers: from then on `openSession`
 *  applies a new folder's start/pause switch itself. */
let opensRunning = false;

/** User-visible diagnostics: everything the extension does lands here for debugging failures. */
const output = vscode.window.createOutputChannel('Progress');
function log(...args: unknown[]): void {
  const line = args.map(String).join(' ');
  output.appendLine(line);
  // AND ON DISK. The output channel is gone the moment the window reloads, which is exactly what a
  // user does when the board misbehaves — so the evidence was always destroyed by the first thing
  // anyone tried. `appendLogLine` never throws; see log-file.ts.
  appendLogLine(line);
}

/**
 * ── ONE OPEN TRACKER FOLDER ─────────────────────────────────────────────────────────────────────
 *
 * A window keeps SEVERAL tracker folders open at once, each running on its own: its own tracker
 * connection (`guide.ts` holds one runtime per root), live board watch, three lanes, pause switch,
 * folder-ownership record and activity feed. Opening a second folder never stops, pauses or
 * disconnects the first; a worker started in one keeps its lane, its judge and its tracker writes
 * in that folder whatever the board is showing.
 *
 * The ACTIVE folder (`activeSession`) is only the one the board is looking at: it decides whose
 * snapshot is built and pushed, and which folder a board intent acts on. Nothing else.
 *
 * What is NOT here is shared on purpose: accounts, their caps and sign-in state, refusal notices
 * and vision attempts are facts about an ACCOUNT, and every folder's lanes spend the same ones.
 */
interface FolderSession {
  readonly root: string;
  /** The user's start/pause switch for this folder — see `applyPaused`. */
  paused: boolean;
  /** True when `paused` is on only because this window did not own the folder — lifted by
   *  `turnOwnership` once it does (`ownershipSwitch`). */
  pausedByOwnership?: boolean;
  /** True while "Stop workers" is in flight — see `stopWorkersNow`. Repainted into `lane.stopping`. */
  stopping: boolean;
  /** Set by `deactivate`: the host is going away. A worker run or a silence that settles after it
   *  is not read, judged or logged — there is no host left to act on the answer. */
  closed?: boolean;
  /** What this window is, for this folder — see `turnOwnership`. */
  ownership: BoardOwnership;
  ownershipTimer?: ReturnType<typeof setInterval>;
  /** The live tracker subscription that drives unattended repaints and the validate lane's wake. */
  boardWatch?: BoardWatch;
  livePushTimer?: NodeJS.Timeout;
  triageSupervisor?: TriageSupervisor;
  taskSupervisor?: TaskSupervisor;
  validateSupervisor?: ValidateSupervisor;
  /** What the board shows while a lane's worker is being judged — see THE SILENCE SUPERVISOR. */
  readonly supervised: {
    task?: LaneSupervision;
    triage?: LaneSupervision;
    validate?: LaneSupervision;
  };
  /** Context the supervisor has already pushed onto a lane's task this run — so a ruling repeated
   *  at the next look does not write the same note to the task again. */
  readonly supervisorNotes: Partial<Record<WorkerRole, string>>;
  /** The supervisor findings this window has filed — per TASK and for the whole session, see
   *  `finding-ledger.ts`. */
  readonly findingLedger: FindingLedger;
  /** Tasks (short ids) a supervisor stopped but the tracker would not park — kept out of every lane
   *  for the session, so the ruling still ends the loop. See `holdOut`. */
  readonly heldOut: Set<string>;
  /** Recipe space of each task whose completed change waits for its verdict before the weave lane
   *  lands it (short id → space). The validate lane runs that task's validator there. */
  readonly laneSpaces: Map<string, string>;
  /** The tracker's page for the task each supervised lane is on — see `readTaskView`. */
  readonly supervisedContext: Partial<Record<WorkerRole, string>>;
  /** The subtasks a stopped run's task is decomposed into, per lane. */
  readonly pendingSplit: Partial<Record<WorkerRole, SplitPart[] | undefined>>;
  /** The question a stopped task is frozen with, per lane. */
  readonly pendingFreeze: Partial<
    Record<WorkerRole, { ask: string; summary?: string; verify?: string }>
  >;
  /** Why each lane is NOT WORKING, in the supervisor's own words — see `laneState`. */
  readonly laneReasons: { task?: string; triage?: string; validate?: string };
  /** Why a lane skipped its spawn, when a cap is the reason — see SESSION CAPS. */
  readonly limitSkip: { task?: string; triage?: string; validate?: string };
  /** Every running task worker, keyed by its task: the pair it is on and the walk it started from. */
  readonly taskRuns: TaskRuns;
  /**
   * EACH LANE'S CHAIN AS WALKED WHEN ITS LAST WORKER WAS SPAWNED — what that worker actually runs
   * (or ran) on. User report, 2026-09-25: "when i toggle profile, task lanes lie about what actually
   * runs there (and show instead what would run there if it tried to start now)". A switch flipped
   * mid-run moves the NEXT spawn, never the worker already running, so the lane row paints this and
   * not a fresh walk. Cleared when a spawn finds nothing runnable: then the live walk is what says why.
   * Painted only while that worker is alive (`laneChainTraces`).
   */
  readonly runTraces: Partial<Record<WorkerRole, ChainStepView[]>>;
  /** Tasks whose run was stopped because a step ahead of it came back — read back as `rerouted`. */
  readonly preempted: Set<string>;
  /** Consecutive runs that ended with NOTHING, per lane and subject — see `ruleOnStalledExit`. */
  readonly exitStreak: Map<string, number>;
  /** How the last ruled-on run per lane and subject ended, and how many in a row ended that way —
   *  see `same-way-exits.ts`. */
  readonly sameWayExits: SameWayStreaks;
  readonly activity: ActivityFeed;
  /** The most recently computed snapshot; re-sent on resubscribe so a slow open never shows a
   *  blank board, and what switching back to this folder paints first. */
  lastSnapshot?: BoardSnapshot;
  /** The facts of the LAST board read, so the next one is logged only if it says something new. */
  lastBoardFacts: BoardReadFacts | null;
  /** Sticky board health message, cleared by the next successful snapshot. */
  stickyError: null | string;
  /** What the previous snapshot said about the notification events; the baseline for the next. */
  lastNotificationFacts?: NotificationFacts;
  /** Open questions for the user, from this folder's latest read — its tab's indicator. Kept
   *  current in the background too (`refreshTabQuestions`). Null until read. */
  openQuestions: null | number;
  /** Answers waiting to be read, from the same read as `openQuestions`. Null until read. */
  readyAnswers: null | number;
  /** Open, active and validating task counts from the same read — the tab's flow numbers, so a
   *  background folder never shows a working dot over an empty flow (msg:mqleovkkk8px95934opb). */
  flow: TabStatus['flow'];
}

/** The tab's flow numbers out of a tracker read; null when any of them was not read. */
function flowOf(
  counts: null | { open?: null | number; active?: null | number; validating?: null | number },
): TabStatus['flow'] {
  const { open, active, validating } = counts ?? {};
  if (open == null || active == null || validating == null) return null;
  return { open, active, validating };
}

/** Every folder this window has open, by absolute root. */
const sessions = new Map<string, FolderSession>();

/** The extension context, for opening a folder after activation (`activeSession`). */
let hostContext: undefined | vscode.ExtensionContext;
/** Stops this host's heartbeat for `scripts/harness-watchdog.mjs` — see `host-heartbeat.ts`. */
let stopHeartbeat: undefined | (() => void);

/** This window's open folder tabs, in tab order — see `folder-tabs.ts`. Restored at activation. */
let folderTabs: FolderTabs | undefined;

function tabs(): FolderTabs {
  if (!folderTabs) throw new Error('the folder tabs are not restored yet');
  return folderTabs;
}

/**
 * The folder the board is looking at, opened on first use. Lazily, because the active root can
 * move without a pick — the `projectRoot` setting, the workspace folder — and the answer must be
 * a running folder either way.
 */
function activeSession(): FolderSession {
  if (!hostContext) throw new Error('Progress is not activated');
  return openSession(hostContext, projectRootDir());
}

function isActive(s: FolderSession): boolean {
  return s.root === projectRootDir();
}

/**
 * Surface a host-side failure: output channel, and — when it is about the folder the board is on —
 * a live `error` frame to each board. A folder in the background keeps it as its sticky line, which
 * the board shows once that folder is active again.
 */
function reportBoardIssue(message: string, s?: FolderSession): void {
  const about = s ?? sessions.get(projectRootDir());
  log(`ERROR ${about && !isActive(about) ? `[${about.root}] ` : ''}${message}`);
  if (about) about.stickyError = message;
  if (about && !isActive(about)) return;
  const frame: { type: 'error'; message: string } = { type: 'error', message };
  post(panel?.webview, frame);
  post(boardView?.webview, frame);
}

/**
 * The user's start/pause switch for automatic spawning (`FolderSession.paused`).
 *
 * SCOPE: one folder in this window, and nothing wider. Pausing the folder being reviewed cannot
 * stop the lanes of another folder open beside it, or of another window working another project. It persists as the
 * tracker's `.guide/stop-requested` sentinel: a folder paused before a reload opens paused, any
 * other opens running — see `paused-default.ts` for the user's decisions behind that.
 *
 * WHAT PAUSE DOES: it stops the NEXT worker, never the one already running. Pause is
 * `supervisor.stop()`, which detaches the live subscription and clears the recheck timer; a worker
 * subprocess that is mid-run keeps its promise and finishes. Killing it would leave a half-written
 * tree and a task checked out `in_progress` with nobody on it. The Board says so on screen
 * (`lane.finishing`), because a worker row still visible after pressing pause otherwise reads as a
 * button that did nothing.
 *
 * WHAT EVERY WINDOW OPENS AS: running, unless the folder was paused when the last one closed. See
 * `paused-default.ts` for the reasoning.
 */

/** How long the stop waits for a signalled worker to actually exit, and how often it looks. A
 *  worker that outlives the window is reported, never signalled harder. */
const STOP_WAIT_MS = 15_000;
const STOP_POLL_MS = 250;

/**
 * ONE EDITOR WINDOW PER FOLDER — this window's side of it.
 *
 * The rule, the record and the hand-off are `folder-ownership.ts`; what lives here is the turn of
 * the crank and the two things a turn can do to this window: block the board, and pause the lanes.
 *
 * WHY A POLL AND NOT AN EVENT. The other window is another OS process — there is nothing to
 * subscribe to. A file watcher over the record would fire on the other window's writes but not on
 * the one thing that matters just as much, its worker processes exiting, which no filesystem event
 * announces. One cheap read of two files on a timer answers both.
 */
const OWNERSHIP_POLL_MS = 2_000;

/** The probes the rule runs against this machine: is that editor window still there, and how many
 *  live workers did it spawn (the worker registry, filtered by spawning host). */
const OWNERSHIP_PROBES = { hostAlive: hostIsAlive, liveWorkersOf: liveWorkersOfHost };

/**
 * ONE TURN. Reads the record for the current root, applies the rule, writes what it says to write,
 * and — when the answer changed — says so on the board, in the log and in the activity feed.
 *
 * PAUSING IS PART OF THE TURN, not of the button. A window that loses the folder (or is waiting to
 * get it) must not have lanes attached, and the only honest place to enforce that is the same place
 * that decided it: the press happens in the OTHER window, so there is no local action to hang it
 * off. The user's own pause switch is what is driven, so the person here sees the control they know
 * in the state they know it in, and `applyPaused` refuses to turn it back off until this window
 * owns the folder again.
 */
async function turnOwnership(s: FolderSession): Promise<void> {
  let next: BoardOwnership;
  // The rule counts each host's live workers from the registry copy `aliveClaims` reads: read it
  // fresh first, so a turn before the first background read never counts them as none.
  await loadClaims();
  try {
    let decision = ownershipStep(s.root, thisWindow(), OWNERSHIP_PROBES);
    // A reload starts this window while the old one is still shutting down, so activation's sweep
    // skips its workers as hosted elsewhere. Once that window is gone, take them over here: waiting
    // for them to exit idles the folder for as long as their tasks take.
    // Only a reload of THIS editor adopts: another window's leftovers keep the wait.
    if (decision.state === Ownership.waiting && isReloadOf(readOwner(s.root), thisWindow()) && (await adoptLeftovers()) > 0) {
      await loadClaims();
      decision = ownershipStep(s.root, thisWindow(), OWNERSHIP_PROBES);
    }
    next = { state: decision.state, detail: decision.detail };
  } catch (err) {
    // An unreadable record is not a reason to block a board: a folder nobody can be proven to own
    // is a folder this window may work. Said out loud once, not every two seconds.
    if (s.ownership.state !== Ownership.owner) {
      log(`could not read folder ownership: ${err instanceof Error ? err.message : String(err)}`);
    }
    return;
  }
  const changed = next.state !== s.ownership.state || next.detail !== s.ownership.detail;
  s.ownership = next;
  const owner = next.state === Ownership.owner;
  const turn = ownershipSwitch({ owner, paused: s.paused, pausedByOwnership: s.pausedByOwnership === true });
  if (turn === 'pause') {
    // Not `applyPaused` twice over: that function repaints and pushes by itself, and it is the one
    // that also writes the tracker's stop sentinel so a guide session on the other side of this
    // folder stops spawning too.
    await applyPaused(s, true);
    s.pausedByOwnership = true;
  } else if (turn === 'resume') {
    // The pause above, lifted: without this a folder that was still held when it opened stayed
    // paused for good, and in a background tab nothing said why (msg:fk2xfmwv61jln43g7j0o).
    log(`${s.root} is this window's now — its lanes start`);
    await applyPaused(s, false);
  }
  if (!changed) return;
  log(`folder ownership of ${s.root}: ${next.state} — ${next.detail}`);
  s.activity.record({ kind: 'system', text: next.detail });
  await queueSnapshotPush();
}

let adopting: Promise<number> | undefined;

/** Takes over workers whose spawning window is gone (`adoptForeignWorkers` skips any whose host is
 *  still alive), puts them on the board, and returns how many. One pass at a time across folders. */
function adoptLeftovers(): Promise<number> {
  const workers = adoptedWorkers;
  if (!workers) return Promise.resolve(0);
  adopting ??= adoptForeignWorkers()
    .then(adopted => {
      workers.adopt(adopted);
      for (const worker of adopted) {
        const text = `took over the ${worker.role} worker (pid ${worker.pid})${worker.subject ? ` on ${worker.subject}` : ''} left running by a previous window`;
        log(`${text} in ${worker.root ?? 'its folder'}`);
        sessions.get(worker.root ?? projectRootDir())?.activity.record({ kind: 'system', text, taskId: worker.subject });
      }
      return adopted.length;
    })
    .finally(() => {
      adopting = undefined;
    });
  return adopting;
}

/** Start the turn, and keep turning, until the folder is closed (`closeSession`). */
function startOwnershipWatch(s: FolderSession): void {
  const turn = (): void => {
    void turnOwnership(s).catch(() => undefined);
  };
  turn();
  s.ownershipTimer = setInterval(turn, OWNERSHIP_POLL_MS);
}

function stopOwnershipWatch(s: FolderSession): void {
  if (s.ownershipTimer) clearInterval(s.ownershipTimer);
  s.ownershipTimer = undefined;
}

/**
 * "TAKE OVER" — the only control a blocked board carries.
 *
 * It writes a CLAIM and nothing else: the window that holds the folder pauses itself and hands over
 * once its own workers have finished, and this board stays blocked until they have actually exited.
 * Taking it by force would mean either killing another window's worker mid-edit or running beside
 * it, and both are the thing this whole feature exists to stop.
 */
async function takeOverFolder(s: FolderSession): Promise<void> {
  const self = thisWindow();
  writeOwner(s.root, claimFolder(readOwner(s.root), self));
  log(`asked the window working ${s.root} to hand it over`);
  s.activity.record({
    kind: 'system',
    text: 'asked the other editor window to hand this folder over — it stops, and this board unblocks once its workers have exited',
  });
  await turnOwnership(s);
  await queueSnapshotPush();
}

/** Apply the switch: stop or restart this folder's lanes, repaint every board. Persisted through
 *  the stop sentinel it writes. */
async function applyPaused(s: FolderSession, next: boolean): Promise<void> {
  // A WINDOW THAT DOES NOT OWN THE FOLDER CANNOT START WORK IN IT. The blocked board offers no
  // Continue control at all, so this is not a path the user can reach — it is the guard for every
  // other caller (a palette command, a future surface, a race between a hand-off and a press).
  if (!next && s.ownership.state !== Ownership.owner) {
    log(`refused to resume ${s.root}: ${s.ownership.detail}`);
    return;
  }
  s.paused = next;
  s.pausedByOwnership = false;
  log(
    `spawning in ${s.root} ${next ? 'paused' : 'resumed'} by the user — kept across window reloads`,
  );
  s.activity.record({
    kind: 'system',
    text: next
      ? 'paused by you — no new worker starts; one already running finishes'
      : 'resumed by you — the lanes pick work up again',
  });
  // The same switch, written where EVERY lane can see it — including the ones this extension did
  // not spawn. The supervisors below are stopped in-process, but a Claude Code session running the
  // progress-guide hooks decides on its own whether to spawn a triage/task worker, and the only
  // thing it reads is the tracker's `.guide/stop-requested` sentinel (reported by `counts` as
  // `stop_requested`). Without this line the button pauses the board's own lanes and the session
  // on the other side of the same tracker keeps spawning — which is the state the button exists to
  // end. Best-effort: a root that cannot be written is logged, never fatal to the switch itself.
  try {
    if (next) requestStop(s.root);
    else clearStopRequest(s.root);
  } catch (err) {
    log(`could not record the stop request: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (next) {
    // Detach every lane. No call here touches a worker that is already running.
    await s.triageSupervisor?.stop();
    await s.taskSupervisor?.stop();
    await s.validateSupervisor?.stop();
  } else {
    s.triageSupervisor?.start();
    s.taskSupervisor?.start();
    s.validateSupervisor?.start();
    // Resuming is also a "look again": a lane that was waiting out a backoff from before the pause
    // should not sit out the rest of it just because the user's switch went back on.
    retryLanes(s);
  }
  await queueSnapshotPush();
}

/** "Look again" on every lane of one folder. */
function retryLanes(s: FolderSession): void {
  s.triageSupervisor?.retry();
  s.taskSupervisor?.retry();
  s.validateSupervisor?.retry();
}

/** "Look again" on every lane of every open folder — for a change no folder owns (a setting, an
 *  account coming back). */
function retryAllLanes(): void {
  for (const s of sessions.values()) retryLanes(s);
}

/**
 * "LOOK AGAIN" — the board's reach to ONE lane's `retry()`, and the only one that works with the
 * start/pause switch left ON.
 *
 * WHY IT STILL EXISTS, now that nothing latches. The attempt cap this button was built for is
 * gone (user ruling, 2026-09-20: it decided nothing and only put sticks in the wheels) — a lane
 * that gets nowhere on one subject now waits, longer each time, and comes back on its own. What is
 * left for the button is the WAIT: when the user has just fixed the cause (bound a profile,
 * changed a model, freed the tree) they should not have to sit out a backoff that can be five
 * minutes long, and every other path into `retry()` is somewhere the reader of a held lane is not
 * — the resume half of the pause switch, the `progress-harness.run` palette command, a settings
 * change, a tracker reconnect.
 *
 * It is per-lane on purpose. `retry()` is a supervisor's method and a held triage lane and a held
 * task lane are two different situations; the button is rendered on the lane row that is held, so
 * the press names the lane it is about.
 *
 * Spawning nothing is a legitimate outcome: if the cause is still there the lane goes straight back
 * to `held` (or back into its wait) with a freshly logged reason, which is the honest answer to
 * "look again".
 */
async function lookAgain(s: FolderSession, role: WorkerRole): Promise<void> {
  const supervisor =
    role === 'task'
      ? s.taskSupervisor
      : role === 'triage'
        ? s.triageSupervisor
        : role === 'validate'
          ? s.validateSupervisor
          : undefined;
  if (!supervisor) return;
  log(`${role} lane in ${s.root}: look again — attempt counts forgotten at your request`);
  s.activity.record({
    kind: 'system',
    text: `${role} lane: looked again at your request — the attempt count that held it is forgotten`,
  });
  supervisor.retry();
  await queueSnapshotPush();
}

/**
 * RETRY A MODEL THAT IS OFF — the Retry button beside it on the board and the Profiles tab. User
 * message, 2026-10-19: "We need a button to retry model (e.g. if I get more tokens)."
 *
 * The hold goes and every lane in every folder looks again. Still out of tokens? The run that hits
 * the cap holds it again through `noteSessionLimit` with a fresh time, and `limitsTold` is
 * forgotten so that the warning says so instead of the press reading as a silent no-op.
 */
async function retryModel(profile: string, model?: string): Promise<void> {
  retrySessionLimit(profile, model);
  limitsTold.delete(profile);
  const who = model ? `${profile} (${model})` : profile;
  log(`retry ${who}: hold dropped at your request`);
  const assignments = buildAssignments();
  for (const s of sessions.values()) {
    for (const lane of ALL_ROLES) {
      if (assignments[lane]?.profile.name === profile) s.limitSkip[lane] = undefined;
    }
    s.activity.record({
      kind: 'system',
      text: `${who}: retried at your request — the lanes may use it again; if it is still out of tokens it is marked off again with a new return time`,
    });
    retryLanes(s);
  }
  scheduleLimitWake();
  await queueSnapshotPush();
}

/**
 * THIS FOLDER'S WORKERS. A worker keeps running in the folder it was started in when the board is
 * switched to another one; those are offered as "open that folder" (`LaneState.elsewhere`), never
 * counted, painted or stopped here.
 */
function claimsHere(s: FolderSession): WorkerClaim[] {
  return aliveClaims().filter(c => inRoot(c, s.root));
}

function agentsHere(s: FolderSession): BoardAgent[] {
  return liveAgents().filter(a => a.root === undefined || a.root === s.root);
}

/**
 * "STOP WORKERS" — the control pause is not. Pause stops the next worker and lets the running one
 * finish, which is right for "that is enough for now" and useless for "stop, now": a worker mid-run
 * can hold a lane for its whole timeout.
 *
 * What it does, in this order and for these reasons:
 *  1. PAUSE FIRST. Terminating a worker while its lane is still attached just hands the lane its
 *     next task — the supervisor sees the worker return and drains again. Pause detaches the lanes,
 *     so nothing replaces what is about to be stopped.
 *  2. SIGTERM every worker in the registry, this host's own included (`stopAllWorkers`). Never
 *     SIGKILL: a worker's progress is durable as far as the `guide step` pages it has already sent,
 *     and cutting it between an edit and its page is how finished work vanishes from the tracker.
 *     The tasks those workers were holding are released, still in progress, by the same path that
 *     covers a crashed window — see `stranded-tasks.ts`.
 *  3. WAIT FOR THEM TO ACTUALLY GO, repainting while it waits. `lane.stopping` holds the button
 *     disabled until the process table agrees, because the only honest moment to re-enable it is
 *     when there is nothing left running.
 */
async function stopWorkersNow(s: FolderSession): Promise<void> {
  if (s.stopping) return;
  s.stopping = true;
  try {
    await applyPaused(s, true);
    const signalled = await stopAllWorkers({}, s.root);
    adoptedWorkers?.drop(signalled.map(w => w.pid));
    for (const worker of signalled) {
      const line = `stopped the ${worker.role} worker (pid ${worker.pid})${worker.subject ? ` on ${worker.subject}` : ''} — you pressed Stop`;
      log(line);
      s.activity.record({ kind: 'system', text: line, taskId: worker.subject });
    }
    await queueSnapshotPush();
    // Poll the process table, not a promise: the workers we just signalled may have been spawned by
    // an earlier host, and this one has nothing to await for those.
    for (let waited = 0; waited < STOP_WAIT_MS; waited += STOP_POLL_MS) {
      if (claimsHere(s).length === 0) break;
      await new Promise(resolve => setTimeout(resolve, STOP_POLL_MS));
    }
    const left = claimsHere(s);
    if (left.length > 0) {
      // Said out loud rather than escalated: SIGKILL is the one thing this harness will not do.
      const line = `${left.length} worker(s) have not exited yet (pid ${left.map(c => c.pid).join(', ')}) — they were asked to stop and are still finishing; nothing is killed harder than that`;
      log(line);
      s.activity.record({ kind: 'system', text: line });
    }
  } finally {
    s.stopping = false;
    await queueSnapshotPush();
  }
}

/**
 * The `in_progress` tasks NO LANE HERE IS ON — short ids, as the board prints them.
 *
 * Two different things land in this list and the harness cannot tell them apart from this side:
 * a live worker in another window or a plugin-driven Claude Code session, and a claim left behind
 * by a worker that was stopped (the row stays `in_progress` forever — there is no reaper). That
 * ambiguity is why the board must not call either one "another session", and why the control that
 * clears them is the user's to press rather than something that sweeps on a timer.
 */
async function unattendedClaims(s: FolderSession): Promise<string[]> {
  const onIt = new Set(
    agentsHere(s)
      .filter(a => a.alive && a.taskId)
      .map(a => a.taskId),
  );
  // A task worker still winding down after a stop is still on its task: its claim stays in the
  // registry until the pid is gone (see `WorkerClaim.stoppedAt`), and its task is not ours to free.
  for (const claim of claimsHere(s)) {
    if (claim.role === 'task' && claim.subject) onIt.add(shortTaskId(claim.subject));
  }
  const { tasks } = await getBoardData(s.root);
  return tasks.filter(t => t.stateRaw === 'in_progress' && !onIt.has(t.id)).map(t => t.id);
}

/**
 * "STOP OTHER SESSIONS" — end what is running against this tracker that this window does not own,
 * and hand back every claim nobody here is serving.
 *
 * Activation already reaps foreign workers, but only at activation: a window opened (or reloaded)
 * later in the day spawns workers this window keeps meeting as `in_progress` rows no lane here
 * holds, with no way to end them short of another reload. This is that way, in the same order the
 * activation path uses: SIGTERM the foreign workers (never SIGKILL — see `worker-registry.ts`),
 * then release the tasks.
 *
 * IT RELEASES MORE THAN THE REGISTRY NAMES, and that is the point. A worker stopped mid-task
 * leaves an `in_progress` row with no process behind it and no registry entry either, so a reap
 * alone cleared nothing and the button looked broken. `releaseStrandedTasks` only touches rows
 * that are STILL `in_progress`, and the release is recorded on each task's own work log, so a
 * genuinely live session's task is handed back with its history intact rather than silently lost.
 *
 * This window's OWN workers are untouched: that is what "Stop workers" is for.
 */
async function stopOtherSessions(s: FolderSession): Promise<void> {
  const held: string[] = [];
  const { signalled, released } = await reapForeignWorkers({}, s.root);
  adoptedWorkers?.drop(signalled.map(w => w.pid));
  // Only the workers that are GONE free their tasks. One still winding down keeps its claim, and
  // with it its task, until a later sweep finds its pid gone.
  for (const worker of released) if (worker.subject) held.push(worker.subject);
  for (const worker of signalled) {
    const line = `stopped the ${worker.role} worker (pid ${worker.pid})${worker.subject ? ` on ${worker.subject}` : ''} — you asked to end the other sessions`;
    log(line);
    s.activity.record({ kind: 'system', text: line, taskId: worker.subject });
  }
  try {
    held.push(...(await unattendedClaims(s)));
    if (held.length > 0) {
      const db = await connectToRoot(s);
      for (const released of await releaseStrandedTasks(db, held, parkRepeatedRelease(s))) {
        const line = `released ${released.id} "${released.title}" — no lane here was on it; it stays in progress, first in line`;
        log(line);
        s.activity.record({ kind: 'system', text: line, taskId: released.id });
      }
    }
  } catch (err) {
    log(`could not release the held tasks: ${err instanceof Error ? err.message : String(err)}`);
  }
  await queueSnapshotPush();
}

/** Stuck control folder (set at activate): live check runs and the board's overrule/stop. */
let liveRunDir = '';

export function activate(context: vscode.ExtensionContext): void {
  // The root's own log, before anything else: the first lines of a run are the ones that explain a
  // board that never filled, and `buildSnapshot` — which also points it at the picked root — may be
  // seconds away. The meter starts outside `ownTime`: its profiler setup (110 ms in a real window,
  // 2026-10-10) is the measuring, not this extension's work.
  setLogFileRoot(projectRootDir());
  startupBegin();
  ownTime(() => activateOwn(context));
}

function activateOwn(context: vscode.ExtensionContext): void {
  hostContext = context;
  log('activating');
  stopHeartbeat = startHeartbeat(join(hostStateDir(), 'heartbeats'), INSTANCE_ID, projectRootDir());
  // Every check runner spawned from here lists its live run where the board reads and writes.
  liveRunDir = stuckControlDir(hostStateDir());
  // Real vectors for anything this host writes or searches — a board capture must embed with the
  // same model a worker does, or it lands a zero vector no similarity search can ever rank.
  // Lazy inside: nothing is loaded until a code path actually embeds.
  registerModelEmbedder();
  log(`log file: ${logFilePath() ?? 'none'}`);
  // Last session's model rosters paint the pickers at once, and are re-read from the CLIs now.
  restoreModelCache(context.globalState);
  void maybeRefreshModels();
  // THE AGENTS' LIVE QUERY. The board's live subscription covers the tracker tables, and can never
  // fire for a worker starting, changing lane or dying — that state is in-process. This is the
  // matching push side: the registry announces its own change and the repaint follows it, so a
  // lane badge can never sit stale waiting for an unrelated tracker write to repaint it, and no
  // future caller of `applyWorkerUpdate` has to remember to ask. Subscribed before anything can
  // spawn a worker; `deactivate` drops it with `resetAgents`.
  onAgentsChanged(() => {
    const s = activeSession();
    const now = withLiveAgents(
      s.lastSnapshot,
      s.root,
      agentsWithTaskSummaries(s, s.lastSnapshot?.tasks ?? []),
      trackerPendingSnapshot(),
    );
    postBoard(panel?.webview, now);
    postBoard(boardView?.webview, now);
    void queueSnapshotPush();
  });
  // Accounts are read off the host thread and land a moment later; a list that differs from the
  // one painted re-reads the settings half (profiles adopt their account from it) and repaints.
  onAccountsChanged(() => {
    invalidateConfigSection();
    void queueSnapshotPush();
  });
  void refreshAccounts();
  // CLOSE THE CREATION GATE BEFORE ANYTHING ELSE RUNS. Opening a board is a read; from here on,
  // no code path may create a `.guide/` as a side effect of connecting (see guide-dir.ts). The one
  // permitted creation is `createTrackerForWrite`, reached only by the user adding a task.
  setGuideDirCreation(false);
  // A reload replaces this host but not the workers the last one spawned — they are subprocesses,
  // and nothing kills them when their parent goes. Left alone they keep holding tasks `in_progress`
  // and writing work-log lines that no lane on this board can account for. Reaped BEFORE anything
  // reads the tracker, so the first snapshot this window paints is already free of them.
  // Read BEFORE the reap: the reaper drops every entry it handles, and these ids are the only
  // record of which task each of those workers was holding. Released on the first attach, once
  // there is a tracker connection to release them in.
  // ADOPTED FIRST: a live worker with a run dir to follow is re-claimed under this host, so it is
  // neither stranded nor reaped below — its task stays `in_progress` and keeps running.
  // The `ps` behind it runs off the host thread; until the sweep lands no folder's lanes start
  // (`opensRunning` is still false), so none spawns beside a worker it should take over.
  const sweep = processSnapshot([registryPath(), judgeRegistryPath()]);
  // What a worker that died with its host started: its sampled descendants, from the ledger.
  void reapDeadRunLedgers(runLedgerDir()).then(pids => {
    if (pids.length) log(`stopped ${pids.length} process(es) dead workers left running: ${pids.join(', ')}`);
  });
  void reapStrandedScratchDaemons().then(pids => {
    if (pids.length) log(`stopped ${pids.length} stranded scratch tracker daemon(s): ${pids.join(', ')}`);
  });
  // BRING THE OLD ROLE BINDINGS AND FALLBACK GRAPH FORWARD, once. `loadLaneChains` already reads
  // them as chains until this write lands, so nothing waits on it — it is here only so the user
  // ends up with a `laneChains` they can see and edit. Both old keys are left where they are.
  void migrateLaneChainsOnce().catch(err => {
    log(`could not write the migrated lane chains: ${String(err)}`);
  });
  // A CAP OUTLIVES THE RELOAD: the holds come back with their reset times, and the wake is re-armed
  // for the soonest, so a capped model stays capped and the lanes still resume at its reset.
  persistSessionLimits(context.workspaceState);
  scheduleLimitWake();
  applyAgentChoice();
  chosenRoot = context.workspaceState.get<string>(ACTIVE_TAB_KEY);
  log(
    chosenRoot
      ? `tracker root restored from this workspace: ${chosenRoot}`
      : 'no tracker root picked in this workspace yet — using the workspace folder; pick another on the board',
  );
  if (context.workspaceState.get<boolean>(LEGACY_PAUSED_KEY) !== undefined) {
    void context.workspaceState.update(LEGACY_PAUSED_KEY, undefined);
    log(
      `cleared the switch this workspace had stored under ${LEGACY_PAUSED_KEY} — it is no longer remembered`,
    );
  }
  // Register surfaces FIRST so a half-broken runtime (missing daemon, bad config) still leaves the
  // board usable and able to SHOW the error instead of silently failing to open.
  try {
    context.subscriptions.push(
      vscode.commands.registerCommand('progress-harness.openPanel', () => {
        openPanel(context);
      }),
      // Not a spawn: every lane spawns itself. This is the "look again" the three supervisors
      // expose, for when a lane went `held` and the reason (an unbound profile, a rejected model)
      // has since been fixed. It can never produce a second concurrent worker in any one lane.
      vscode.commands.registerCommand('progress-harness.run', () => {
        retryAllLanes();
      }),
      vscode.window.registerWebviewViewProvider(
        'progressHarness.board',
        new (class implements vscode.WebviewViewProvider {
          resolveWebviewView(webviewView: vscode.WebviewView): void {
            ownTime(() => {
              boardView = webviewView;
              webviewView.webview.options = {
                enableScripts: true,
                localResourceRoots: [
                  vscode.Uri.joinPath(context.extensionUri, 'media'),
                  vscode.Uri.joinPath(context.extensionUri, 'dist', 'web'),
                ],
              };
              webviewView.webview.onDidReceiveMessage(
                intentListener<WebviewIntent>(
                  msg => handleIntent(context, webviewView.webview, msg),
                  reportBoardIssue,
                ),
              );
              webviewView.onDidDispose(() => {
                if (boardView === webviewView) boardView = undefined;
              });
              try {
                webviewView.webview.html = webviewHtml(webviewView.webview, context);
              } catch (err) {
                reportBoardIssue(
                  `could not build the webview shell: ${err instanceof Error ? err.message : String(err)}`,
                );
              }
              void queueSnapshotPush();
            });
          }
        })(),
        { webviewOptions: { retainContextWhenHidden: true } },
      ),
      // Rebuild snapshots when settings change (e.g. profiles/roles edited in Settings UI).
      vscode.workspace.onDidChangeConfiguration(e => {
        if (!e.affectsConfiguration('progressHarness')) return;
        applyAgentChoice();
        invalidateConfigSection();
        void queueSnapshotPush();
        // A lane that was held because no worker could be started deserves another look the moment
        // the setting behind that is changed — otherwise fixing the profile would need a reload.
        retryAllLanes();
        scheduleSwitchBackOn();
      }),
      // The selection the board's toggle attaches. Tracked here rather than read at send time: a
      // focused webview PANEL clears `activeTextEditor`, so by the time the user presses send the
      // editor they selected in is no longer "active".
      vscode.window.onDidChangeTextEditorSelection(e => {
        noteEditorSelection(e.textEditor);
      }),
      vscode.window.onDidChangeActiveTextEditor(editor => {
        if (editor) noteEditorSelection(editor);
      }),
    );
    if (vscode.window.activeTextEditor) noteEditorSelection(vscode.window.activeTextEditor);
    scheduleSwitchBackOn();
  } catch (err) {
    reportBoardIssue(`activation failed: ${err instanceof Error ? err.message : String(err)}`);
    vscode.window.showErrorMessage(
      `Progress failed to activate: ${err instanceof Error ? err.message : String(err)}`,
    );
    return;
  }

  // A dropped socket used to be SILENT AND PERMANENT. Measured 2026-09-17 on the user's window:
  // the machine slept, the driver exhausted its five reconnect attempts, and every surface here
  // is event-driven — so the board painted an empty project, all three lanes sat "idle — waiting
  // on the live subscription" with 53 open tasks, and only a window reload brought them back.
  // The runtime now replaces a connection it cannot trust; this is the half that TELLS the lanes,
  // because a LIVE SELECT does not survive the replacement and nobody else would re-take it.
  context.subscriptions.push({
    dispose: observeGuideConnection((event, root) => {
      log(`tracker connection ${event} (${root})`);
      if (event !== 'reopened') return;
      const s = sessions.get(root);
      if (s) retryLanes(s);
      void queueSnapshotPush();
    }),
  });

  // Before any worker spawns: every worker's env and brief read the hub.
  startMcpHub();

  // Now (and only now) reopen this workspace's folder tabs, each as its own session, the board on
  // the active one; failures here are fatal for DATA but still leave the board open so it can
  // report them.
  try {
    folderTabs = FolderTabs.restore(
      {
        state: context.workspaceState,
        hasTracker: hasGuideDir,
        createTracker: root => {
          const dir = createGuideDir(root);
          log(`created a new tracker at ${dir} — asked for by adding ${root} as a folder tab`);
          invalidateConfigSection();
        },
        open: root => openSession(context, root),
        close: closeSession,
      },
      projectRootDir(),
    );
    log(
      `folder tabs restored: ${folderTabs
        .list()
        .map(t => t.root)
        .join(', ')}`,
    );
  } catch (err) {
    reportBoardIssue(
      `tracker runtime init failed (root=${projectRootDir()}): ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  // WATCHED FROM HERE, paused or not: the watch is what puts a taken-over worker on the board —
  // see `adopted-workers.ts`. Each worker is watched by the folder it runs in, which is opened for
  // it if the board is on another one: its lane, its judge and its tracker writes are that folder's.
  adoptedWorkers = createAdoptedWorkers({
    watch: claim => {
      const s = openSession(context, claim.root ?? projectRootDir());
      return runAdoptedWorker(buildHarnessContext(context, s) ?? boardOnlyContext(s), claim);
    },
    read: (claim, result) => readAdoptedRun(context, claim, result),
    alive: pidAlive,
  });
  const workers = adoptedWorkers;
  void sweep
    .then(processes => ownTime(() => sweepPreviousWindow(processes, workers)))
    .catch((err: unknown) => {
      reportBoardIssue(
        `could not sweep the previous window's workers: ${err instanceof Error ? err.message : String(err)}`,
      );
    });

  vscode.commands.executeCommand('setContext', 'progressHarness.active', true);
  log('activated');
  startupMark('activate() returned');
  queueSnapshotPush().catch((err: unknown) => {
    reportBoardIssue(
      `initial snapshot failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  });
}

/**
 * The previous window's workers, once activation's `ps` is back: adopted, reaped or left, then
 * every open folder gets its opening switch. Their held tasks are released in the folder the first
 * attach would have used — it ran before the sweep, with nothing to release yet.
 */
async function sweepPreviousWindow(
  processes: Pick<ReapDeps, 'alive' | 'commandOf'>,
  workers: AdoptedWorkers,
): Promise<void> {
  try {
    const adopted = await adoptForeignWorkers(processes);
    for (const worker of adopted) {
      log(
        `took over the ${worker.role} worker (pid ${worker.pid})${worker.subject ? ` on ${worker.subject}` : ''} in ${worker.root ?? 'its folder'} left running by a previous window`,
      );
    }
    // A worker the reap signalled that is still winding down keeps its claim, and its task stays
    // held until a later sweep finds its pid gone — the task lane's live-worker guard sees it meanwhile.
    const reload = await reapOnReload(processes);
    strandedSubjects = reload.stranded;
    const orphans = reload.signalled.map(
      orphan =>
        `stopped an orphaned ${orphan.role} worker (pid ${orphan.pid}) left running by a previous window`,
    );
    for (const line of orphans) log(line);
    for (const judge of await reapOrphanedJudges(processes)) {
      log(`stopped an orphaned judge (pid ${judge.pid}) left running by a previous window`);
    }
    workers.adopt(adopted);
    for (const worker of adopted) {
      sessions.get(worker.root ?? projectRootDir())?.activity.record({
        kind: 'system',
        text: `took over the ${worker.role} worker (pid ${worker.pid})${worker.subject ? ` on ${worker.subject}` : ''} left running by a previous window`,
        taskId: worker.subject,
      });
    }
    for (const line of orphans)
      sessions.get(projectRootDir())?.activity.record({ kind: 'system', text: line });
    const first = sessions.values().next().value;
    if (first) void releaseStrandedHolds(first);
  } finally {
    // Every folder open at activation starts running unless its stop sentinel says it was paused —
    // see `pausedAtActivation` — and so does one opened from here on (a new tab, a root picked on
    // the board), from `openSession`.
    opensRunning = true;
    for (const s of sessions.values()) applyOpeningSwitch(s, workers);
  }
}

/**
 * OPEN A TRACKER FOLDER in this window — or hand back the one already open. Every folder decides
 * whether this window may work it BEFORE any lane exists, then starts running (`paused-default.ts`)
 * unless it was paused or another window owns it, and runs on its own until the window goes: switching the board to
 * another folder leaves it exactly as it was.
 */
function openSession(context: vscode.ExtensionContext, root: string): FolderSession {
  const held = sessions.get(root);
  if (held) return held;
  const s: FolderSession = {
    root,
    paused: true,
    stopping: false,
    // Starts as owner: a folder whose ownership is not resolved yet must not paint a blocked board
    // over a folder nobody else has.
    ownership: { state: Ownership.owner, detail: 'this window is working this folder' },
    supervised: {},
    supervisorNotes: {},
    findingLedger: new FindingLedger(),
    heldOut: new Set(),
    laneSpaces: new Map(),
    supervisedContext: {},
    pendingSplit: {},
    pendingFreeze: {},
    laneReasons: {},
    limitSkip: {},
    runTraces: {},
    taskRuns: new TaskRuns(),
    preempted: new Set(),
    exitStreak: new Map(),
    sameWayExits: new Map(),
    activity: createActivityFeed(),
    lastBoardFacts: null,
    stickyError: null,
    openQuestions: null,
    readyAnswers: null,
    flow: null,
  };
  sessions.set(root, s);
  log(
    `opened ${root} — ${
      hasGuideDir(root)
        ? `tracker at ${guideDirPath(root)}`
        : 'NO tracker in this folder; the board stays empty and nothing is created until you add a task or pick another root'
    }`,
  );
  // BEFORE ANY LANE. This is what decides whether this window may work this folder at all, and a
  // window that must not work it should never have had a lane attached in the first place. The
  // first turn is synchronous inside `startOwnershipWatch`, so by the time the supervisors below
  // start, `paused` already reflects a folder another window is holding.
  try {
    startOwnershipWatch(s);
  } catch (err) {
    reportBoardIssue(
      `folder ownership watch failed to start: ${err instanceof Error ? err.message : String(err)}`,
      s,
    );
  }
  // Triage is not a button: as soon as an unprocessed message exists (backlog SELECT) or arrives
  // (LIVE SELECT on `message`), one triage worker is spawned for that one message. Neither is the
  // task lane: whenever the tracker has a servable task, exactly one task worker is spawned on it.
  const lanes = [
    ['triage', startTriageSupervisor],
    ['validate', startValidateSupervisor],
    ['task', startTaskSupervisor],
  ] as const;
  for (const [lane, start] of lanes) {
    try {
      start(context, s);
    } catch (err) {
      reportBoardIssue(
        `${lane} supervisor failed to start: ${err instanceof Error ? err.message : String(err)}`,
        s,
      );
    }
  }
  // Repaint on tracker writes instead of on button presses — see `attachSession`. A folder with no
  // tracker is subscribed to NOTHING: opening the connection is what used to create `.guide/`.
  attachSession(s);
  // Opened during activation, the switch is applied by `activate` once the previous window's
  // workers are adopted — a lane started before that would spawn beside a worker it should take
  // over. Opened later, it is applied here, the same way.
  if (opensRunning && adoptedWorkers) applyOpeningSwitch(s, adoptedWorkers);
  return s;
}

/** The switch a newly opened folder starts with (`pausedAtActivation`), logged and applied. */
function applyOpeningSwitch(s: FolderSession, adopted: AdoptedWorkers): void {
  const opening = pausedAtActivation(adopted.pending(s.root).length, stopRequested(s.root));
  log(
    `automatic spawning in ${s.root} is ${opening.paused ? 'PAUSED' : 'RUNNING'} — ${opening.reason}`,
  );
  if (!opening.paused) resumeOpened(s);
}

/** A newly opened folder that was not paused runs (`pausedAtActivation`), unless another window
 *  owns it. */
function resumeOpened(s: FolderSession): void {
  if (s.ownership.state !== Ownership.owner) {
    // Held by another window right now: `turnOwnership` starts it once this window owns it.
    s.pausedByOwnership = true;
    return;
  }
  s.paused = false;
  attachSession(s);
}

/**
 * A NOTIFICATION SHOWS THE HARNESS THAT IS ALREADY THERE. USER REPORT, 2026-09-26: "When I get a
 * notification, it must offer to open the existing Harness, not a new one." The button used to run
 * `openPanel`, which builds an editor-tab board whenever none is open — a second board beside the
 * sidebar one the user was working in. So: the open editor panel, where it already sits; else the
 * sidebar board, which always exists. A notification never creates a panel.
 */
function showHarness(): void {
  if (panel) {
    panel.reveal(panel.viewColumn);
    return;
  }
  void vscode.commands.executeCommand('progressHarness.board.focus');
}

function openPanel(context: vscode.ExtensionContext): void {
  const column = vscode.window.activeTextEditor?.viewColumn;
  if (panel) {
    panel.reveal(column);
    return;
  }

  panel = vscode.window.createWebviewPanel(
    'progressHarness.board',
    'Progress',
    column ?? vscode.ViewColumn.One,
    {
      enableScripts: true,
      // A HIDDEN PANEL KEEPS ITS BOARD. Without this, VS Code tears the webview down the moment
      // another tab covers it and rebuilds it blank on return — and the patch stream is built on a
      // baseline the reader is expected to still hold. USER REPORT, 2026-09-18: "after a while the
      // number of active tasks disappears, Tasks shows no tasks. Reloading the window cures it."
      // The activity-bar view has had this since it was registered; the panel never did.
      retainContextWhenHidden: true,
      localResourceRoots: [
        vscode.Uri.joinPath(context.extensionUri, 'media'),
        vscode.Uri.joinPath(context.extensionUri, 'dist', 'web'),
      ],
    },
  );
  // The tab carries the extension's own icon, the one the activity-bar entry shows.
  panel.iconPath = vscode.Uri.joinPath(context.extensionUri, 'media', 'harness-activity.svg');

  // The SAME listener the activity-bar view gets. This used to catch the rejection into an empty
  // block, under a comment claiming `handleIntent` had already reported it — it had not: it writes
  // the output channel and answers the sender, and the sticky board line is `reportBoardIssue`,
  // which only the caller can add. So an intent that threw was a visible line in the sidebar and
  // silence here.
  panel.webview.onDidReceiveMessage(
    intentListener<WebviewIntent>(
      msg => handleIntent(context, panel!.webview, msg),
      reportBoardIssue,
    ),
    undefined,
    context.subscriptions,
  );
  panel.onDidDispose(
    () => {
      panel = undefined;
    },
    undefined,
    context.subscriptions,
  );

  panel.webview.html = webviewHtml(panel.webview, context);
  void queueSnapshotPush();
}

/**
 * EVERY INTENT ANSWERS BACK — once, here, rather than in 25 cases.
 *
 * The webview applies what the user did straight away and needs two things from the host: that the
 * act landed (so the optimistic copy can be dropped), or that it did not AND WHY (so it can be
 * rolled back and the reason shown where the user is looking). Before this, an intent was
 * fire-and-forget and a failure reached only the output channel — the board simply went on showing
 * the old state with no account of itself.
 *
 * The ack is sent AFTER the repaint each case queues, so a webview that drops its optimistic copy
 * on the ack is dropping it onto state that already arrived. The other order flashes the old row.
 */
async function handleIntent(
  context: vscode.ExtensionContext,
  sender: vscode.Webview,
  msg: WebviewIntent,
): Promise<void> {
  if (msg.id) post(sender, { type: 'intentReceived', id: msg.id });
  try {
    await runIntent(context, sender, withEditorSelection(msg, editorSelection));
    if (msg.id) post(sender, { type: 'intentSettled', id: msg.id });
  } catch (err) {
    const message = intentFailureMessage(err);
    // The banner keeps the leading lines; the log keeps all of it, so a failure whose reason
    // follows the page (a throw after the write) can still be read.
    log(
      `INTENT ${msg.type} failed: ${err instanceof GuideError && err.output.trim() ? err.output.trim() : message}`,
    );
    if (err instanceof TaskNotFound) {
      if (msg.id) post(sender, { type: 'intentFailed', id: msg.id, message, taskGone: true });
      // The row that sent it is stale: the re-read drops it.
      void queueSnapshotPush();
      throw err;
    }
    if (msg.id) post(sender, { type: 'intentFailed', id: msg.id, message });
    // An intent with no id has nobody waiting on it: it still has to be visible somewhere, and the
    // banner is where the user is. Rethrown for the caller's own logging, as before.
    else post(sender, { type: 'error', message });
    throw err;
  }
}

/** Handle an intent from a Vue webview (panel or activity-bar view) and act. */
async function runIntent(
  context: vscode.ExtensionContext,
  sender: vscode.Webview,
  msg: WebviewIntent,
): Promise<void> {
  // Every intent acts on the folder the board is showing; a root-less tracker call reaches it too.
  const s = activeSession();
  setGuideRuntime(s.root);
  switch (msg.type) {
    case 'acknowledgeNote':
      return acknowledgeNote(msg.noteId).then(queueSnapshotPush);
    case 'addAccount':
      return addAccount(msg.backend);
    case 'addTaskContext':
      return addTaskContext(msg.taskId, msg.note, msg.attachments ?? []).then(queueSnapshotPush);
    case 'correctTaskNote':
      return correctTaskNote(msg.taskId, msg.noteId, msg.text).then(queueSnapshotPush);
    case 'deleteTaskNote':
      return deleteTaskNote(msg.taskId, msg.noteId).then(queueSnapshotPush);
    case 'approveFinding':
    case 'disapproveFinding':
    case 'dismissFinding':
    case 'editFinding':
    case 'holdFinding':
    case 'unholdFinding':
    case 'setFindingAutoaccept':
    case 'setFindingPolicy':
      return runFindingsIntent(msg).then(queueSnapshotPush);
    case 'editMessage':
    case 'takeOverMessage':
    case 'releaseMessage':
      return runInboxIntent(msg).then(queueSnapshotPush);
    case 'deleteMessage':
      return deleteMessage(msg).then(queueSnapshotPush);
    case 'boot':
    case 'resubscribe': {
      // A reader asking to (re)start has no usable baseline — either it never had one, or it
      // noticed a missing version and is asking to be put back on solid ground. Either way the
      // answer is a WHOLE board, and the patch stream restarts from it.
      log(`${msg.type}: a reader asked for a whole board`);
      startupMark(`webview ${msg.type}: asked for a whole board`);
      senderFor(sender).reset();
      frameTasks.delete(sender);
      post(sender, { type: 'editorSelection', selection: selectionView(editorSelection) });
      if (!s.lastSnapshot) {
        postBoard(sender, trackerPendingSnapshot());
        await boundedPush();
        return;
      }
      postBoard(sender, s.lastSnapshot);
      // AND THEN A FRESH READ. `lastSnapshot` paints instantly, which is the whole point of
      // serving it — but it is also whatever the last successful push left behind, and a reader
      // only ever asks to resubscribe because something went wrong upstream of it. Replaying a
      // stale board and stopping there is how the board came to freeze until the window was
      // reloaded; this makes the reload unnecessary.
      void queueSnapshotPush();
      return;
    }
    case 'createTask': {
      // Queue the words the user typed. `capture-message` takes PLAIN USER WORDS and drops
      // anything else as "not user words" — a JSON payload here filed NOTHING. See capture-intent.
      const words = captureWords(msg);
      if (words === '') return;
      // The folder the words were TYPED in, not the one active now: the user may have switched tabs
      // since pressing send. A folder closed in between files nothing — the box gets the words back.
      const target =
        msg.root === undefined || msg.root === s.root ? s : sessions.get(msg.root);
      if (!target) throw new Error(`the folder ${msg.root} is no longer open — nothing was filed`);
      // Adding a task in a folder with no tracker is the one thing that may create one — and the
      // only one. See `createTrackerForWrite`.
      createTrackerForWrite(target);
      // Pasted images go into the tracker's DATABASE, hung on the message the words just became
      // (user ruling q9ia45k). A failure to store one must not lose the words — the capture already
      // landed — so it is reported and swallowed.
      const pasted = msg.attachments ?? [];
      const { attachmentError } = await fileCapture(target.root, words, pasted);
      if (attachmentError !== undefined) {
        void vscode.window.showWarningMessage(
          `Progress: the task was filed, but ${pasted.length} pasted image(s) were not stored — ${String(attachmentError)}`,
        );
      }
      attachSession(target);
      return queueSnapshotPush();
    }
    case 'deleteProfile':
      await deleteProfile(msg.name);
      // The push that follows a settings write has to READ that write; the config cache is dropped
      // here rather than waiting for the configuration event, which lands on its own schedule.
      invalidateConfigSection();
      return queueSnapshotPush();
    case 'discardTask':
      return discardTask(msg.taskId).then(queueSnapshotPush);
    case 'wakeTask':
      return wakeTask(msg.taskId).then(queueSnapshotPush);
    case 'takeOverTask':
      return takeOverTask(msg.taskId).then(queueSnapshotPush);
    case 'moveTaskToFolder':
      return moveToFolder({ task: msg.taskId }).then(queueSnapshotPush);
    case 'moveMessageToFolder':
      return moveToFolder({ message: msg.messageId }).then(queueSnapshotPush);
    case 'finishTask':
      return finishTask(msg.taskId, msg.id, sender).then(queueSnapshotPush);
    case 'createTaskFromNote':
      return taskFromNote(msg.noteId, msg.ask).then(queueSnapshotPush);
    case 'followUpNote':
      return followUpNote(msg.noteId, msg.ask).then(queueSnapshotPush);
    case 'loadActivityHistory':
      return sendActivityHistory(sender, msg.before, msg.limit);
    case 'loadAttachment':
      return sendAttachment(sender, msg.attachmentId);
    case 'openInEditor':
      return editorFileFor(msg, join(tmpdir(), 'progress-harness-open')).then(file =>
        vscode.commands.executeCommand('vscode.open', vscode.Uri.file(file)),
      );
    case 'loadFinishedTasks': {
      const archived = msg.archived === true;
      const offset = msg.offset ?? 0;
      // The folder the tab asked for, not the one active now: a request sent just after a switch
      // reached the host while it was still on the folder left (msg:e5enzewi3jffdpkn53o4). Only an
      // open folder is read — reading connects, and a connect must not land in a stray directory.
      const root = msg.root && sessions.has(msg.root) ? msg.root : projectRootDir();
      return post(sender, {
        type: 'finishedTasks',
        archived,
        offset,
        root,
        ...(await getFinishedTasks(archived, offset, root)),
      });
    }
    case 'loadTask':
      return sendTask(sender, msg.taskId);
    case 'loadGuidance':
      return sendGuidance(sender);
    case 'loadRecipes':
      return sendRecipes(sender);
    case 'loadAutoRevisions':
      return sendAutoRevisions(sender);
    case 'loadSlowChecks':
      return post(sender, { type: 'slowChecks', checks: slowCheckRows(projectRootDir()), root: projectRootDir() });
    case 'controlLiveRun':
      controlLiveRun(liveRunDir, msg.pid, msg.word);
      return post(sender, { type: 'liveRuns', runs: listLiveRuns(liveRunDir), root: projectRootDir() });
    case 'loadLiveRuns':
      return post(sender, { type: 'liveRuns', runs: listLiveRuns(liveRunDir), root: projectRootDir() });
    case 'pinRecipe':
      return recipeChange(sender, `you ${msg.pinned ? 'pinned' : 'unpinned'} recipe ${msg.op}`, db =>
        setRecipePin(db, msg.op, msg.scope, msg.pinned));
    case 'revertRecipe':
      return recipeChange(sender, `you reverted recipe ${msg.op} to v${msg.version}`, db =>
        revertRecipeTo(db, msg.op, msg.scope, msg.version));
    case 'editRecipe':
      return recipeChange(sender, `you edited recipe ${msg.op}; its trial passed`, db =>
        editRecipeByTrial(db, projectRootDir(), msg.op, msg.scope, msg.body, msg.probe));
    case 'askRecipeChange':
      // Filed like words typed in the add-task box: triage turns it into a task, a worker revises.
      return fileCapture(projectRootDir(), recipeChangeRequest(msg.op, msg.scope, msg.words), []).then(queueSnapshotPush);
    case 'addGuidance':
      return addGuidance(s, msg.text, msg.scope, msg.agentPlaces === true).then(queueSnapshotPush);
    case 'removeGuidance':
      return removeGuidance(msg.entryId).then(() => sendGuidance(sender));
    case 'regenerateGuidance':
      return regenerateGuidance(s, msg.messageId, msg.text)
        .then(queueSnapshotPush)
        .then(() => sendGuidance(sender));
    case 'editGuidance':
      return editGuidanceEntry(msg.entryId, msg.tags, msg.text, msg.rule).then(() => sendGuidance(sender));
    case 'renameGuidanceTag':
      return renameGuidanceTagIn(msg.from, msg.to).then(() => sendGuidance(sender));
    case 'addGuidanceRule':
      return addGuidanceRuleUnder(msg.tag, msg.text, msg.rule).then(() => sendGuidance(sender));
    case 'lookAgain':
      return lookAgain(s, msg.role);
    case 'setTaskLanes':
      return vscode.workspace
        .getConfiguration('progressHarness')
        .update('taskLanes', msg.lanes, vscode.ConfigurationTarget.Global);
    case 'retryModel':
      return retryModel(msg.profile, msg.model);
    case 'moveTask':
      return moveTask(msg.taskId, msg.before, msg.after).then(queueSnapshotPush);
    case 'parkAnswer': {
      // The folder the answer was TYPED in, as for `createTask`: a board switch between the press
      // and here sent it to the new folder's store, which lacks the task (2026-10-03, 17qjb2tx).
      const target =
        msg.root === undefined || msg.root === s.root ? s : sessions.get(msg.root);
      if (!target) throw new Error(`the folder ${msg.root} is no longer open — nothing was answered`);
      return parkAnswer(target, msg.taskId, msg.questionId, msg.answer, msg.attachments ?? []).then(
        queueSnapshotPush,
      );
    }
    case 'parkTask':
      return parkTask(msg.taskId, msg.id, sender).then(queueSnapshotPush);
    case 'stopTask':
      return stopTask(msg.taskId, msg.id, sender).then(queueSnapshotPush);
    case 'reloadMcp': {
      await mcpHub?.refresh();
      break;
    }
    case 'pickBin': {
      // Let the user hand us a CLI's binary when automatic lookup can't find it.
      const b = backendOf(msg.backend);
      const picked = await vscode.window.showOpenDialog({
        canSelectMany: false,
        canSelectFolders: false,
        canSelectFiles: true,
        openLabel: `Use this binary for ${b.label}`,
        title: `Locate the ${b.label} CLI binary`,
        filters: { Executables: ['*'] },
      });
      if (picked?.[0]) {
        await setBackendBin(b.id, picked[0].fsPath);
        setConfiguredBins(configuredBins());
        invalidateConfigSection();
        vscode.window.showInformationMessage(
          `progress-harness: ${b.label} set to ${picked[0].fsPath}`,
        );
      }
      return queueSnapshotPush();
    }
    case 'refreshAccounts':
      // The button whose whole job is "look at the disk again" — so it drops the cached scan and
      // repaints off a fresh one.
      invalidateConfigSection();
      return queueSnapshotPush();
    case 'reopenTask':
      return reopenTask(msg.taskId, msg.id, sender).then(queueSnapshotPush);
    case 'removeAccount':
      return removeAccount(msg.accountId);
    case 'setActiveProfile':
      await setActiveProfile(msg.name);
      invalidateConfigSection();
      return queueSnapshotPush();
    case 'setPaused':
      return applyPaused(s, msg.paused);
    case 'setLaneStep':
      await setLaneStep({
        role: msg.role,
        index: msg.index,
        profile: msg.profile,
        model: msg.model,
        effort: msg.effort,
        off: msg.off,
      });
      invalidateConfigSection();
      return queueSnapshotPush();
    case 'removeLaneStep':
      await removeLaneStep(msg.role, msg.index);
      invalidateConfigSection();
      return queueSnapshotPush();
    case 'moveLaneStep':
      await moveLaneStep(msg.role, msg.from, msg.to);
      invalidateConfigSection();
      return queueSnapshotPush();
    // USER RULING, 2026-09-22: "if model says its incapable, remember." A memory that cannot be
    // cleared is a verdict, so the panel can drop one: the pair is trusted again until it refuses.
    case 'forgetIncapability':
      await saveObservedIncapable(
        forgetIncapability(loadObservedIncapable(), msg.profile, msg.model, msg.capability),
      );
      invalidateConfigSection();
      return queueSnapshotPush();
    case 'setProfileEnabled':
      await setProfileEnabled(msg.profile, msg.enabled, msg.until);
      invalidateConfigSection();
      return queueSnapshotPush();
    case 'setNotification':
      await vscode.workspace
        .getConfiguration('progressHarness')
        .update(`notifications.${msg.kind}`, msg.enabled, vscode.ConfigurationTarget.Global);
      invalidateConfigSection();
      return queueSnapshotPush();
    case 'setSkillOn':
      await switchSkill(msg.root, msg.name, msg.on);
      return queueSnapshotPush();
    case 'setPluginOn':
      await switchPlugin(msg.id, msg.on);
      return queueSnapshotPush();
    case 'reloadExtras':
      return reloadExtras();
    case 'setTrackerRoot':
      return selectTrackerRoot(context, msg.dir, msg.preview);
    case 'addFolderTab':
      return addFolderTab(context);
    case 'closeFolderTab':
      return closeFolderTab(context, msg.root);
    case 'pinFolderTab':
      await tabs().pin(msg.root);
      return queueSnapshotPush();
    case 'renameFolderTab':
      return renameFolderTab(msg.root, msg.name);
    // No push: the webview already shows the view it reports; the stored one is for a reload.
    case 'setFolderView':
      return tabs().setView(msg.root, msg.view, msg.task);
    case 'signInAccount':
      return signInAccount(msg.accountId);
    case 'dismissSignedOut':
      await hostContext?.globalState.update(dismissedKey(msg.accountId), true);
      invalidateConfigSection();
      return queueSnapshotPush();
    case 'stopOtherSessions':
      return stopOtherSessions(s);
    case 'stopWorker':
      // Workers are one-shot subprocesses; the gate re-polls, so a stop surfaces as a wait.
      return;
    case 'stopWorkers':
      return stopWorkersNow(s);
    case 'takeOverFolder':
      return takeOverFolder(s);
    case 'useAccount':
      // The one act that creates a profile: bind one DISCOVERED account. The stored shape is
      // derived from that account by the host — the webview never names or invents one.
      await useAccount(msg.accountId);
      invalidateConfigSection();
      return queueSnapshotPush();
    case 'webviewEcho': {
      log('webview booted and mounted');
      return;
    }
    case 'webviewError': {
      reportBoardIssue(`webview: ${msg.message}${msg.stack ? `\n${msg.stack}` : ''}`);
      return;
    }
  }
}

/**
 * SERVE ONE FILE'S BYTES to the reader that asked for them.
 *
 * The only path by which an attachment's `data` ever reaches a webview. It is read per id and
 * pushed as its own frame instead of riding the snapshot, because the snapshot is re-sent on every
 * tracker change and one stored file is up to 12 MB of base64 (see `BoardTaskAttachment`, which
 * has no `data` field at all, and `board-read.ts`'s `SELECT * OMIT data`).
 *
 * A file nobody can find THROWS, so the refusal travels the ack channel (`intentFailed`) and the
 * card can say why it is showing no picture — rather than a frame the webview would have to
 * invent a meaning for.
 */
/**
 * SERVE ONE PAGE OF PAST ACTIVITY to the dialog that scrolled for it.
 *
 * The only path by which anything older than this window's own feed reaches a webview. It reads the
 * tracker's `work_log` over every task (`activity-history.ts` says why that, and why it is read once
 * and paged in memory) and pushes the page as its own frame rather than growing the snapshot, which
 * is re-sent on every tracker change.
 *
 * A read that FAILS throws, so the refusal travels the ack channel (`intentFailed`) and the dialog
 * can say why it stopped loading — rather than an empty page the reader would read as "that is all
 * there ever was".
 */
async function sendActivityHistory(
  sender: vscode.Webview,
  before: string | undefined,
  limit: number | undefined,
): Promise<void> {
  const page = await activityHistoryPage(
    async () => readWorkLogHistory(await connectGuide(), HISTORY_TASK_CAP),
    before,
    limit ?? HISTORY_PAGE,
  );
  post(sender, { type: 'activityHistory', before, events: page.events, more: page.more });
}

async function sendAttachment(sender: vscode.Webview, attachmentId: string): Promise<void> {
  if (attachmentId.startsWith('file:')) {
    const image = await readLocalImage(attachmentId.slice('file:'.length));
    post(sender, { type: 'attachment', id: attachmentId, ...image });
    return;
  }
  const row = await attachmentBySid(await connectGuide(), attachmentId);
  if (!row) throw new Error(`no attachment att:${attachmentId} in this tracker`);
  post(sender, { type: 'attachment', id: attachmentId, mime: row.mime, data: row.data });
}

async function sendTask(sender: vscode.Webview, taskId: string): Promise<void> {
  const task = await getBoardTask(taskId);
  if (!task) throw new TaskNotFound(taskId);
  post(sender, { type: 'task', task });
}

async function sendRecipes(sender: vscode.Webview): Promise<void> {
  const root = projectRootDir();
  post(sender, { type: 'recipes', recipes: await readRecipes(await connectGuide(), root), root });
}

async function sendAutoRevisions(sender: vscode.Webview): Promise<void> {
  post(sender, { type: 'autoRevisions', revisions: await readAutoRevisions(await connectGuide()), root: projectRootDir() });
}

/** One recipe write, logged to activity, answered by a fresh `recipes` frame — also when it fails,
 *  so the tab shows what is stored now. */
async function recipeChange(
  sender: vscode.Webview, text: string, write: (db: Surreal) => Promise<void>,
): Promise<void> {
  try {
    await write(await connectGuide());
    activeSession().activity.record({ kind: 'system', text });
  } finally {
    await sendRecipes(sender);
  }
}

async function sendGuidance(sender: vscode.Webview): Promise<void> {
  const root = projectRootDir();
  post(sender, {
    type: 'guidance',
    entries: await readGuidanceEntries(await connectGuide()),
    root,
  });
}

/**
 * GUIDANCE THE USER WROTE, as they wrote it — filed as a guidance message, so the triage lane is
 * woken for it and its page asks the worker to split it into index entries (tag, title, rule).
 * Written in-process like `createTask`'s attachments: the words go straight to the message table.
 */
async function addGuidance(
  s: FolderSession,
  text: string,
  scope: string[] = [],
  agentPlaces = false,
): Promise<void> {
  if (text.trim() === '') return;
  createTrackerForWrite(s);
  await captureGuidance(await connectGuide(), text.trim(), scope, agentPlaces);
  attachSession(s);
  s.activity.record({
    kind: 'system',
    text: 'you sent guidance for agents — triage files it into the index',
  });
}

async function removeGuidance(entryId: string): Promise<void> {
  await runGuide(['step', removeGuidancePayload(entryId)], { timeoutMs: 30_000 });
  activeSession().activity.record({
    kind: 'system',
    text: `you removed guidance entry ${entryId}`,
  });
}

/** Regenerate: the entries from one guidance message go, and the adjusted words are triaged
 *  again like any guidance the user sends. */
async function regenerateGuidance(
  s: FolderSession,
  messageId: string,
  text: string,
): Promise<void> {
  createTrackerForWrite(s);
  await regenerateGuidanceFrom(await connectGuide(), messageId, text);
  attachSession(s);
  s.activity.record({
    kind: 'system',
    text: 'you adjusted guidance for agents — triage files it again',
  });
}

async function editGuidanceEntry(entryId: string, tags: string[], text: string, rule: string): Promise<void> {
  await editGuidance(await connectGuide(), entryId, tags, text, rule);
  activeSession().activity.record({ kind: 'system', text: `you edited guidance entry ${entryId}` });
}

async function renameGuidanceTagIn(from: string, to: string): Promise<void> {
  await renameGuidanceTag(await connectGuide(), from, to);
  activeSession().activity.record({
    kind: 'system',
    text: `you renamed guidance tag ${from} to ${to}`,
  });
}

async function addGuidanceRuleUnder(tag: string, text: string, rule: string): Promise<void> {
  await addGuidanceRule(await connectGuide(), tag, text, rule);
  activeSession().activity.record({
    kind: 'system',
    text: `you added a guidance rule under ${tag}`,
  });
}

/**
 * WHO IS ACTUALLY SIGNED IN — one probe per account directory, cached (see `auth-status.ts`).
 *
 * Read through `peek` when a snapshot is built (painting must never spawn a process) and refreshed
 * in the background, so the answer arrives in the NEXT frame rather than holding this one up.
 */
const authCaches = new Map<string, AuthStatusCache>();

/** The sign-in cache for one CLI; none for a CLI whose accounts cannot be signed out. */
function authFor(backend: string): AuthStatusCache | undefined {
  const b = backendOf(backend);
  if (!b.auth) return undefined;
  let cache = authCaches.get(b.id);
  if (!cache) {
    cache = new AuthStatusCache({ exe: () => backendBin(b), probe: b.auth.probe });
    authCaches.set(b.id, cache);
  }
  return cache;
}

/** The last probe's answer for the account a profile or account row runs as. */
function peekAuth(a: { backend: string; configDir?: string }): AuthStatus | undefined {
  return authFor(a.backend)?.peek(a.configDir ?? '');
}

/** Global, like the warned flag: one dismiss holds in every panel and window until the next sign-out. */
const dismissedKey = (accountId: string) => `signedOutDismissed:${accountId}`;

/** The accounts as discovered, each carrying the last probe's answer. */
function accountsWithAuth(): DiscoveredAccount[] {
  return discoverAccounts().map(acc => {
    const status = peekAuth(acc);
    const alertDismissed = hostContext?.globalState.get<boolean>(dismissedKey(acc.id)) === true;
    return status ? { ...acc, auth: status.state, authWhy: status.why, alertDismissed } : acc;
  });
}

/**
 * Ask about every account that can be signed out, and repaint only if an ANSWER CHANGED. Called
 * from the snapshot path, so the first frame after the panel opens carries whatever was already
 * known and the next one carries the truth; a probe that says the same thing as last time repaints
 * nothing.
 */
async function refreshAuthStatuses(): Promise<void> {
  const seen = new Set<string>();
  let moved = false;
  let cameBack = false;
  let signedIn = false;
  for (const acc of discoverAccounts()) {
    const auth = authFor(acc.backend);
    const dir = acc.configDir ?? '';
    if (!auth || seen.has(`${acc.backend}\0${dir}`)) continue;
    seen.add(`${acc.backend}\0${dir}`);
    const before = auth.peek(dir)?.state;
    const after = await auth.get(dir);
    if (after.state !== before) moved = true;
    if (before === 'out' && after.state === 'in') cameBack = true;
    // `before` is undefined right after a sign-in from the panel (it drops the entry first).
    if (before !== 'in' && after.state === 'in') signedIn = true;
    // `before` is undefined right after a sign-in from the panel (it drops the entry first), so the
    // hub hears every arrival at `in`: it was holding the account as out from a broker's answer.
    if (before !== 'in' && after.state === 'in') {
      for (const p of loadProfiles()) {
        if (p.backend === acc.backend && (p.configDir ?? '') === dir && mcpHub?.signedIn(p.name)) {
          cameBack = true;
        }
      }
    }
    // A logged-out account is worth a line in the log the first time it is seen that way: it is
    // the reason every run under it will fail, and the log is where that is looked for afterwards.
    // Profiles are shared by every folder and window, so is the "already warned" flag: one toast per
    // sign-out across all windows, cleared when the account signs back in (user ask, 2026-11-16).
    const warnedKey = `signedOutWarned:${acc.backend}\0${dir}`;
    if (after.state === 'in') {
      void hostContext?.globalState.update(warnedKey, undefined);
      void hostContext?.globalState.update(dismissedKey(acc.id), undefined);
    }
    // An account whose every profile is switched off runs nothing, so its sign-out is no news.
    const off = new Set(loadDisabledProfiles());
    const bound = loadProfiles().filter(p => p.backend === acc.backend && (p.configDir ?? '') === dir);
    const inUse = bound.length === 0 || bound.some(p => !off.has(p.name));
    if (
      after.state === 'out' &&
      before !== 'out' &&
      inUse &&
      !hostContext?.globalState.get<boolean>(warnedKey)
    ) {
      void hostContext?.globalState.update(warnedKey, true);
      log(
        `the ${backendOf(acc.backend).label} account in ${dir || "the CLI's own config"} is signed OUT — workers and judges running as it will answer "Not logged in". Sign it in from the Profiles panel.`,
      );
      // The log alone went unseen while nothing ran for hours (2026-11-16): say it where the user is.
      void vscode.window
        .showWarningMessage(
          `progress-harness: ${acc.label} is signed out — lanes bound to it cannot run.`,
          'Sign in',
        )
        .then(pick => {
          if (pick === 'Sign in') void signInAccount(acc.id);
        });
    }
  }
  // The accounts live in the 5-second config cache, so a changed answer has to drop it or the
  // repaint below paints the same stale row back.
  if (moved) {
    invalidateConfigSection();
    await queueSnapshotPush();
  }
  // A signed-in account may serve what deferred tasks wait for: the hub re-asks, then releases them.
  if (cameBack) void mcpHub?.refresh();
  // Lanes held on a signed-out account start now, not after their backoff (user ask, 2026-11-16).
  if (signedIn) retryAllLanes();
}

/**
 * IS THE ACCOUNT BEHIND THIS LANE SIGNED IN? — asked BEFORE a run is started, because a run under a
 * signed-out account is not a run: the CLI answers `Not logged in · Please run /login` and the lane
 * burns a dispatch, a work-log line and a supervisor ruling on it.
 *
 * Returns the reason to REFUSE, or `undefined` to go ahead. Only a probe that actually says "out"
 * refuses — `unknown` starts the run, because guessing here would stop working lanes dead.
 */
async function signedOutReason(
  assignment: WorkerAssignment<LaneRole>,
): Promise<string | undefined> {
  const auth = authFor(assignment.profile.backend);
  if (!auth) return undefined;
  const dir = assignment.profile.configDir ?? '';
  const status = await auth.get(dir);
  if (status.state !== 'out') return undefined;
  return `the account it runs as (${assignment.profile.name}${dir ? `, ${dir}` : ''}) is signed out of the ${backendFor(assignment.profile).label} CLI — sign it in from the Profiles tab`;
}

/**
 * THE BROWSER SIGN-IN for one account directory, under a cancellable notification. The panel opens
 * the browser only through here, and every launch names its account in the log that outlives the
 * window (`log-file.ts`): a sign-in page with no line beside it came from somewhere else.
 */
async function browserSignIn(b: AgentBackend, configDir: string, title: string) {
  const auth = b.auth;
  const bin = findBin(b);
  if (!auth || !bin) return undefined;
  return vscode.window.withProgress(
    { cancellable: true, location: vscode.ProgressLocation.Notification, title },
    async (progress, token) => {
      const run = auth.login({
        bin,
        configDir,
        onUrl: () => {
          progress.report({ message: 'Waiting for the browser…' });
        },
      });
      token.onCancellationRequested(() => {
        run.cancel();
      });
      return run.done;
    },
  );
}

/**
 * SIGN AN EXISTING ACCOUNT BACK IN. The same browser round trip as adding one, on a directory that
 * is already there.
 */
async function signInAccount(accountId: string): Promise<void> {
  const account = discoverAccounts().find(a => a.id === accountId);
  const b = account && backendOf(account.backend);
  if (!account || !b?.auth) {
    vscode.window.showWarningMessage(
      `progress-harness: ${accountId} is not an account this panel can sign in.`,
    );
    return;
  }
  if (!findBin(b)) {
    vscode.window.showErrorMessage(
      `progress-harness: no ${b.binName} CLI is on PATH, so there is nothing to sign in with.`,
    );
    return;
  }
  log(
    `sign-in requested for the account “${account.label}” (${account.configDir || "the CLI's own config"}) — opening the browser`,
  );
  const outcome = await browserSignIn(
    b,
    account.configDir ?? '',
    `Signing in “${account.label}” — approve it in your browser`,
  );
  // Whatever happened, what we knew about this account is now out of date.
  authFor(b.id)?.refresh(account.configDir ?? '');
  invalidateConfigSection();
  await refreshAuthStatuses();
  await queueSnapshotPush();
  if (!outcome) return;
  if (outcome.ok) {
    vscode.window.showInformationMessage(
      `progress-harness: “${account.label}” is signed in${outcome.email ? ` as ${outcome.email}` : ''}. Its lanes can run again.`,
    );
    return;
  }
  const open = outcome.url ? 'Open the sign-in page' : undefined;
  const picked = await vscode.window.showWarningMessage(
    `progress-harness: the sign-in for “${account.label}” did not finish, so it is still signed out.`,
    ...(open ? [open] : []),
  );
  if (picked === open && outcome.url) await vscode.env.openExternal(vscode.Uri.parse(outcome.url));
}

/**
 * ADD AN ACCOUNT — name it, and the browser does the rest.
 *
 * An extra account is an extra config directory under the CLI's accounts root, selected at spawn
 * time by the backend. This makes that directory and then runs the CLI's browser sign-in for it:
 * no terminal, nothing to paste.
 *
 * What the host does NOT do is sign in as anybody. The approval happens in the user's browser as
 * their browser session; this waits for the CLI to exit and then reads one field, the new
 * account's email, back out of the directory so the panel can label the row.
 *
 * The row exists from the moment the directory does, so a sign-in that is abandoned or fails still
 * leaves a usable account-in-waiting rather than nothing — and the notification hands back the
 * sign-in URL to open by hand when the browser never came up.
 */
async function addAccount(backend: string): Promise<void> {
  const b = backendOf(backend);
  const root = b.auth?.accountsRoot?.();
  if (!root) return;
  const typed = await vscode.window.showInputBox({
    title: `Add a ${b.label} account`,
    prompt: `A name for this account's config directory under ${root}. It becomes the account's key, so keep it short — "work" is the usual one. Your browser opens next to sign it in.`,
    value: 'work',
    validateInput: v =>
      v.trim() === '' ? 'Give the account a name — it is the directory it lives in.' : null,
  });
  if (typed === undefined) return; // dismissed — nothing made, nothing to repaint
  const name = accountDirName(typed);
  const dir = createAccountDir(b.id, typed);
  if (!dir) return;
  // The directory exists NOW, so the panel shows its row while the sign-in is still running rather
  // than only after it lands.
  invalidateConfigSection();
  await queueSnapshotPush();

  if (!findBin(b)) {
    vscode.window.showErrorMessage(
      `progress-harness: made the config directory ${dir}, but no ${b.binName} CLI is on PATH to sign it in with.`,
    );
    return;
  }
  log(`sign-in requested for the new ${b.label} account "${name}" (${dir}) — opening the browser`);
  const outcome = await browserSignIn(
    b,
    dir,
    `Signing in the ${b.label} account "${name}" — approve it in your browser`,
  );

  // Whatever happened, the directory may now carry an account — repaint before saying anything.
  invalidateConfigSection();
  await queueSnapshotPush();
  if (!outcome) return;

  if (outcome.ok) {
    vscode.window.showInformationMessage(
      `progress-harness: ${b.label} account "${name}" is signed in${outcome.email ? ` as ${outcome.email}` : ''}${outcome.org ? ` (${outcome.org})` : ''}. Workers can run as it now — it is in the Profiles panel.`,
    );
    return;
  }
  const open = outcome.url ? 'Open the sign-in page' : undefined;
  const picked = await vscode.window.showWarningMessage(
    `progress-harness: the sign-in for "${name}" did not finish. Its config directory ${dir} is in the Profiles panel and waiting — press Add an account again with the same name to retry.`,
    ...(open ? [open] : []),
  );
  if (picked === open && outcome.url) await vscode.env.openExternal(vscode.Uri.parse(outcome.url));
}

/**
 * DELETE AN ADDED ACCOUNT — the profile that runs as it AND the config directory that holds its
 * sign-in, which is the account itself.
 *
 * "Stop using" next to it is the reversible one: it drops the profile and leaves the account
 * signed in, one click from being used again.
 *
 * It only ever deletes directories the extension made: the path is DERIVED from the account id by
 * `addedAccountDir`, which answers null for the CLI's own sign-in and for any name that could climb
 * out of the accounts root. The confirmation is modal and names the account, because the sign-in
 * inside really is destroyed — signing it back in means the browser again.
 */
async function removeAccount(accountId: string): Promise<void> {
  const account = discoverAccounts().find(a => a.id === accountId);
  const b = backendOf(account?.backend ?? accountId.split(':')[0]);
  const root = b.auth?.accountsRoot?.();
  const dir = root ? addedAccountDir(root, b.id, accountId) : null;
  if (!dir) {
    vscode.window.showWarningMessage(
      `progress-harness: ${accountId} is not an account this panel added, so it cannot delete it. The CLI's own sign-in is managed with the CLI.`,
    );
    return;
  }
  const label = account?.label ?? accountId;
  const confirmed = await vscode.window.showWarningMessage(
    `Delete the ${b.label} account “${label}”?`,
    {
      modal: true,
      detail: `Its config directory ${dir} is removed, which signs that account out on this machine. Any role running as it falls back to the default account. Signing it in again means going through the browser again.`,
    },
    'Delete account',
  );
  if (confirmed !== 'Delete account') return; // dismissed — nothing deleted

  const profile = loadProfiles().find(p => p.backend === b.id && p.configDir === dir);
  if (profile) await deleteProfile(profile.name);
  rmSync(dir, { force: true, recursive: true });
  invalidateConfigSection();
  await queueSnapshotPush();
  vscode.window.showInformationMessage(
    `progress-harness: deleted the ${b.label} account “${label}” and its config directory.`,
  );
}

/**
 * Resolve the per-role profile+model+effort assignments from settings (defaults to the active
 * profile). Re-read on every spawn rather than captured once: that is what makes a model or effort
 * change while workers run reach the NEXT worker without a reload. The resolution itself is
 * `resolveAssignments`, kept free of `vscode` so it can be asserted on directly.
 */
export function buildAssignments(): Partial<Record<WorkerRole, WorkerAssignment>> {
  return resolveAssignments({
    profiles: loadProfiles(),
    chains: loadLaneChains(),
    allRoles: ALL_ROLES,
    fallback: activeProfile(),
    offers: rosterOffers,
  });
}

/** Everything a worker in folder `s` needs, resolved from settings. Null when no profile is
 *  configured yet. */
function buildHarnessContext(
  context: vscode.ExtensionContext,
  s: FolderSession,
): HarnessContext | null {
  const projectRoot = s.root;
  const cfg = vscode.workspace.getConfiguration('progressHarness');
  const assignments = buildAssignments();
  if (!assignments.task || !assignments.triage) return null;
  const trackerCli: JudgeTracker = {
    guideCliBin: join(context.extensionUri.fsPath, 'dist', 'guide-cli.cjs'),
    nodeBin: process.execPath,
  };
  return {
    askTool: 'webview question panel',
    assignments,
    ...trackerCli,
    projectRoot,
    mcpAccounts: () => mcpHub?.accounts() ?? [],
    skillNames: profile => laneSkills(projectRoot, profile),
    workerIdleMs: cfg.get<number>('workerIdleMs', 600_000),
    // The judge runs its own lane's chain, else the VALIDATE lane's, else the task lane's
    // (`judgeAssignment`). With none bound there is no judge, and `superviseSilence` falls back to
    // waiting rather than guessing.
    onSilence: report =>
      ruleOnSilence(
        s,
        report,
        judgeFor(s, assignments, trackerCli, {
          lane: report.role,
          taskId: report.role === 'triage' ? undefined : subjectTask(report.steps, report.subject),
        }),
      ),
    onStopped: stop => onSupervisorStop(s, stop),
    onUpdate: paintWorkerUpdate(s),
  };
}

/** What every worker update does on this side: the row, the feed line, the repaint. */
function paintWorkerUpdate(s: FolderSession): NonNullable<HarnessContext['onUpdate']> {
  return upd => {
    // The worker is talking again (or gone): whatever the supervisor was weighing is over.
    if (upd.lane && upd.state !== 'starting') clearSupervision(s, upd.lane);
    if (upd.lane === 'task' && upd.step) void switchAtProgressLog(s, upd.step, upd.taskId);
    applyWorkerUpdate({ ...upd, root: s.root });
    // `working` is the same run as `starting` seen a moment later — one line per worker per
    // lifecycle step is a feed; two is noise.
    if (upd.state !== 'working') {
      s.activity.record({
        kind: 'worker',
        lane: upd.lane,
        taskId: shortTaskId(upd.taskId),
        text: upd.message,
      });
    }
    // KEPT even though `applyWorkerUpdate` now announces its own change: that announcement fires
    // mid-update, BEFORE the activity line above exists, so the snapshot it starts could be built
    // without it. This second push is the one that carries the whole update; the pump coalesces
    // the pair into one follow-up read, so the cost is nothing and the subscription stays the
    // floor rather than the ceiling.
    void queueSnapshotPush();
  };
}

/**
 * Enough of a context to WATCH a taken-over worker when no lane profile is bound yet: its row is
 * painted, nothing is judged, and no lane runs without a profile anyway.
 */
function boardOnlyContext(s: FolderSession): HarnessContext {
  return {
    askTool: 'webview question panel',
    assignments: {},
    guideCliBin: '',
    nodeBin: process.execPath,
    projectRoot: s.root,
    onUpdate: paintWorkerUpdate(s),
  };
}

/**
 * ── THE SILENCE SUPERVISOR ──────────────────────────────────────────────────────────────────────
 *
 * What the board shows while a lane's worker is being judged (`FolderSession.supervised`). Per
 * lane, never a lane of its own: "under supervision" is a state of the work that lane is already
 * doing (the user's own ruling, 2026-09-17), so it is painted on that lane's row.
 */

/** A lane's worker spoke, returned or was stopped: it is not under supervision any more. */
function clearSupervision(s: FolderSession, lane?: WorkerRole): void {
  if (!lane) return;
  // The lane key is a closed union, and the entries have to LEAVE these records: the board reads
  // `supervised[lane]` for presence, and a key kept with `undefined` still paints the violet pill.
  /* oxlint-disable typescript/no-dynamic-delete -- closed WorkerRole key; presence is the state */
  delete s.supervised[lane];
  delete s.supervisorNotes[lane];
  delete s.supervisedContext[lane];
  /* oxlint-enable typescript/no-dynamic-delete */
}

/**
 * THE RULING, and the powers that come with it.
 *
 * Called by the worker runtime when a worker has been quiet for the silence window. It gathers
 * what the host can see that the runtime cannot (the processes running under the worker), asks
 * `supervisor.ts` to rule, applies what can be applied WHILE THE WORKER LIVES — that is only the
 * context note, and only because `enrich` notifies a running worker — and hands the runtime a
 * wait-or-stop.
 *
 * Everything that touches the TASK's state (a parked question, a release) waits for the process to
 * be gone and happens in `onSupervisorStop`: parking on an in-progress task evicts its holder, and
 * evicting a worker that is still writing is the bug this whole mechanism exists to avoid.
 */
/**
 * THE SUPERVISOR FILES WHAT IT SAW WRONG WITH THE HANDLING. The judge cannot reach the tracker, so
 * its `finding` is parked here, through the same `park` page a worker uses: it waits for the user's
 * approval like any other finding. Parking writes a message, not the task, so it is safe while the
 * worker still runs. Once per task per session — a task judged again and again files one finding,
 * not one per ruling.
 */
async function parkSupervisorFinding(
  s: FolderSession,
  lane: WorkerRole,
  taskId: string | undefined,
  finding: SupervisorVerdict['finding'],
): Promise<void> {
  if (!finding || !s.findingLedger.claim(lane, taskId, finding.text)) return;
  try {
    await runGuide(
      [
        'step',
        JSON.stringify({
          page: 'park',
          ...(taskId ? { task: taskId } : {}),
          kind: finding.kind,
          text: `[supervisor] ${finding.text}`,
        }),
      ],
      { root: s.root, timeoutMs: 30_000 },
    );
    s.activity.record({
      kind: 'system',
      lane: 'supervisor',
      taskId: taskId ? shortTaskId(taskId) : undefined,
      text: `the supervisor parked a finding (${finding.kind}): ${finding.text}`,
    });
  } catch (err) {
    log(`supervisor could not park a finding: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function ruleOnSilence(
  s: FolderSession,
  report: SilenceReport,
  judge: ((prompt: string) => Promise<string>) | undefined,
): Promise<SilenceRuling> {
  if (s.closed) return { action: 'wait', reason: 'the host is shutting down' };
  // A WORKER OUTSIDE THIS FOLDER is left running. Everything below reads and writes THIS folder's
  // tracker, where that worker's task is not — a judge given no case file from the wrong folder
  // must not be what ends its run. Its own folder's session judges it.
  if (report.cwd !== s.root) {
    return {
      action: 'wait',
      reason: `quiet for ${Math.round(report.quietMs / 1000)}s, but it works ${report.cwd} and this lane is ${s.root}'s — left running`,
    };
  }
  const lane = report.role;
  const taskId = report.role === 'triage' ? undefined : subjectTask(report.steps, report.subject);
  const since = new Date(Date.now() - report.quietMs).toISOString();
  // THE TICKET FOR THIS RUN. Every write below the judge's `await` is guarded by it: the object is
  // whatever `supervised[lane]` still holds, and `clearSupervision` (a worker update, a return, a
  // stop) deletes it. So if the run this ruling is about ended while the judge was reading — and a
  // judge can take minutes — the identity check fails and nothing is written.
  //
  // MEASURED 2026-09-17: the task lane showed "quiet 34m" over a worker that had been running for
  // 7 minutes. The old run went quiet, its judge hung, the worker finished and the lane started the
  // next task, and only then did the judge time out — and the ruling painted the dead run's numbers
  // over the live one. The runtime has the same guard on its side (`lastBeat !== beatAt`); this is
  // the board's half of it.
  const ticket: LaneSupervision = {
    since,
    quietMs: report.quietMs,
    note: 'gone quiet — looking at what it is actually doing',
    judging: true,
  };
  s.supervised[lane] = ticket;
  s.activity.record({
    kind: 'lane',
    lane,
    taskId: shortTaskId(taskId),
    text: `the ${lane} worker has been quiet for ${Math.round(report.quietMs / 1000)}s — checking whether it is working or wedged`,
  });
  void queueSnapshotPush();

  // THE CASE FILE. The judge rules on the TASK, not only on the silence, so it gets the tracker's
  // own page for it (title, done-when, work log, note handles a split has to carry) and the place
  // the worker's transcript is written. Both are best-effort: a judge with less evidence still
  // rules, and every failure below resolves to waiting anyway.
  const { taskView, taskViewWhy } = taskId ? await readTaskView(s, taskId) : {};
  if (taskView) s.supervisedContext[lane] = taskView;
  const transcripts = transcriptHints({
    backend: report.backend,
    cwd: report.cwd,
    startedAt: Date.now() - report.runningMs,
    configDir: report.configDir,
    recorded: report.subject ? recordedSession(s.root, lane, report.subject) : undefined,
  });
  const store = transcriptStore({
    backend: report.backend,
    cwd: report.cwd,
    configDir: report.configDir,
  });

  let verdict: SupervisorVerdict;
  try {
    verdict = await superviseSilence(
      {
        ...report,
        descendants: await descendantsOf(report.pid),
        taskView,
        taskViewWhy,
        transcripts,
        transcriptStore: store,
      },
      { judge },
    );
  } catch (err) {
    // Belt and braces: `superviseSilence` catches its own judge failures, and a throw from
    // anywhere else must still not be able to end a run.
    verdict = {
      action: 'wait',
      reason: `the supervisor itself failed (${err instanceof Error ? err.message : String(err)}) — leaving the worker running`,
    };
  }

  // THE RUN IT IS ABOUT IS GONE. Nothing here is true any more: not the board line, not a note
  // pushed onto a task nobody is holding, and certainly not a stop for a process that has already
  // exited (the lane may be on its next task by now). Say so in the log and leave everything alone.
  if (s.supervised[lane] !== ticket) {
    log(
      `supervisor [${lane}]: ruling discarded (${verdict.action} — ${verdict.reason}) — that run ended while it was being judged`,
    );
    return { action: 'wait', reason: verdict.reason };
  }
  s.supervised[lane] = { since, quietMs: report.quietMs, note: verdict.reason, judging: false };
  log(`supervisor [${lane}]: ${verdict.action} — ${verdict.reason}`);
  s.activity.record({
    kind: 'lane',
    lane: 'supervisor',
    taskId: shortTaskId(taskId),
    text: `${verdict.judged ? 'the supervisor read the run and ruled' : 'the supervisor ruled'} on the ${lane} worker: ${verdict.reason}`,
  });

  // THE ONLY POWER APPLIED TO A LIVE WORKER. `enrich` as the `supervisor` caller is delivered to
  // the agent holding the task mid-run, which is the whole point: a worker that is stuck on
  // something the supervisor can name gets told — labelled as the supervisor, never as the user.
  if (verdict.note && taskId && s.supervisorNotes[lane] !== verdict.note) {
    s.supervisorNotes[lane] = verdict.note;
    try {
      await runGuide(
        ['step', JSON.stringify({ page: 'enrich', task: taskId, note: verdict.note })],
        { root: s.root, timeoutMs: 30_000, caller: 'supervisor' },
      );
      s.activity.record({
        kind: 'system',
        lane: 'supervisor',
        taskId: shortTaskId(taskId),
        text: `the supervisor added context to ${shortTaskId(taskId)}: ${verdict.note}`,
      });
    } catch (err) {
      log(
        `supervisor could not add context to ${taskId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  await parkSupervisorFinding(s, lane, taskId, verdict.finding);

  void queueSnapshotPush();
  if (verdict.action === 'wait') {
    return { action: 'wait', reason: verdict.reason, recheckMs: verdict.recheckMs };
  }
  // What the ruling asked for, held until the process is gone — every one of these writes to the
  // task, and writing to a task its worker still holds evicts that worker mid-sentence.
  s.pendingSplit[lane] = verdict.action === 'split' ? verdict.parts : undefined;
  s.pendingFreeze[lane] =
    verdict.action === 'stop'
      ? (verdict.question ?? defaultFreeze(verdict.reason, taskView))
      : undefined;
  return { action: 'stop', reason: verdict.reason, release: verdict.action === 'release' };
}

/** The pair the judge WANTS to run — step 0 of the lane `judgeFor` walks. `role` names that lane,
 *  so a cap or a refusal is reported against the judge's own chain, not the lane it is judging. */
function judgeAssignment(
  assignments: Partial<Record<WorkerRole, WorkerAssignment>>,
): WorkerAssignment<LaneRole> | undefined {
  const own = resolveAssignments({
    profiles: loadProfiles(),
    chains: loadLaneChains(),
    allRoles: ['judge'],
    fallback: activeProfile(),
    offers: rosterOffers,
  }).judge;
  return own ?? assignments.validate ?? assignments.task;
}

/**
 * THE JUDGE, resolved the same way for both events it rules on: its OWN lane's chain when the user
 * has filled one in — user ask, 2026-09-26: "Judge should have own lane … so that we could assign
 * cheap agent" — then the VALIDATE lane's, the lane whose whole job is already reading somebody
 * else's run, then the task lane's. There is no fourth case in practice: the harness context does
 * not exist at all without a task profile (`buildHarnessContext`), so "no judge" means "no lanes".
 */
function judgeFor(
  s: FolderSession,
  assignments: Partial<Record<WorkerRole, WorkerAssignment>>,
  tracker: JudgeTracker,
  opts: { lane: WorkerRole; taskId?: string },
): ((prompt: string) => Promise<string>) | undefined {
  const asg = judgeAssignment(assignments);
  if (!asg) return undefined;
  return async prompt => {
    // A JUDGE WHOSE ACCOUNT IS SIGNED OUT IS NOT ASKED ON THAT ACCOUNT — it is asked on the one the
    // user configured to stand in for it. The walk is the lanes' own (`pickFor`), so a rule written
    // for a lane covers its judge, and a stand-in is announced rather than used quietly.
    //
    // WITHOUT a stand-in this still returns the CLI's own sentence instead of spending a spawn to
    // be told it: the supervisor reads it (`lockedOutReply`) as an account problem and freezes the
    // task on a question the USER can act on, which is the right last resort and is unchanged.
    // A JUDGE WHOSE ACCOUNT IS OUT OF BUDGET IS NOT ASKED ON IT EITHER: the walk steps over a held
    // pair like any other (`obstacleIn`), so the judge rules on the next step. It used to return
    // the cap's sentence without walking at all — user message, 2026-09-25: the lanes froze and
    // "spawn supervisor on the same model, that froze too".
    //
    // AND A JUDGE THAT IS ASKED AND DIES IS ASKED AGAIN FROM THE CHAIN — measured 2026-09-23: the
    // judge exited 1 with an API error on stderr and nothing on stdout, so the closure rejected,
    // `ruleOnExit` read `unjudged('the judge could not be run')`, and four runs of a healthy task
    // each paid the same dead spawn and the task was parked on a question about ITSELF. The pre-
    // spawn walk cannot see this class — the pair is not signed out, not capped, not disabled; only
    // the refused spawn reveals it. So each pair that refuses is fed back into the walk as broken,
    // and the standing-in account (or account-model) rules instead. The loop follows the chain, so
    // it can do no more hops than the chain's own bound; when the chain is out, the last refusal is
    // rethrown and the supervisor reads it as the account fact it is (`judgeUnavailable`).
    //
    // THE WALK STARTS FROM WHAT THIS SESSION ALREADY LEARNED. A spawn's refusal is remembered
    // (`judge-audit.ts`), and the NEXT ruling — the validate lane's on the task lane's heels — must
    // not pay the same dead spawn to re-learn it: the remembered pairs seed the walk's `dead` set,
    // and a pair that RULES is forgotten, so a recovered account is the bound judge again the
    // moment it can be.
    const profiles = loadProfiles();
    const signedOut = await signedOutSet(profiles);
    const dead = new Set<string>(rememberedJudgeRefusals());
    const steps = stepsFor(loadLaneChains(), asg.role);
    let lastRefusal: unknown;
    do {
      const choice = pickFor({
        role: asg.role,
        steps,
        profiles,
        fallback: activeProfile(),
        offers: rosterOffers,
        disabledProfiles: loadDisabledProfiles(),
        signedOut,
        // A pair this ask already watched refuse to run — or that an earlier ruling watched refuse
        // and the audit still remembers — is stepped over like any other unusable account, and the
        // walk continues from its own rules.
        broken: (profile, model) => dead.has(`${profile.name}\u0000${model}`),
      });
      if (!choice.assignment) {
        // The chain is out. If a spawn genuinely refused, its own error is the truer sentence for
        // the supervisor to read as the account problem it is. And a refusal the WALK skipped on
        // remembered evidence never spawned — so there is no error to rethrow — but it is still an
        // account fact, and it must reach the supervisor as one (`judgeUnavailable`) rather than as
        // prose that gets re-asked and ends as an unjudged question about the task.
        if (lastRefusal) throw lastRefusal;
        // "Not logged in" only when signing in IS the way out. A chain that ran out on caps, a
        // switch or dead spawns was read as a logged-out judge (measured 2026-09-25: "leaving the
        // worker running until someone logs it back in", with nobody logged out) — it is a judge
        // that cannot run, and the supervisor waits on that without asking the user anything.
        if (choice.why !== 'signedOut') {
          throw judgeRunError({
            err: choice.reason ?? "no step of the judge's chain can run right now",
            durationMs: 0,
          });
        }
        return `Not logged in · Please run /login — ${choice.reason ?? (await signedOutReason(asg))}`;
      }
      if (choice.fellBackFrom) {
        log(`judge: ${choice.reason}`);
        s.activity.record({ kind: 'system', lane: 'supervisor', text: `the judge is ${choice.reason}` });
      }
      // `[judge]` when the judge ran on its own chain, the borrowed lane's name otherwise — so
      // harness.log says which lane's accounts every ruling was paid from.
      log(
        `judge [${asg.role}] ruling for ${opts.lane}${opts.taskId ? ` ${shortTaskId(opts.taskId)}` : ''}` +
          ` on ${choice.assignment.profile.name} (${choice.assignment.model})`,
      );
      try {
        const ruling = await judgeRunner(choice.assignment.profile, choice.assignment.model, {
          cwd: s.root,
          tracker,
        })(prompt);
        // A pair that RULED is a healthy pair — it read a case to the end. Forgetting it lets a
        // recovered account be the bound judge again on the next ruling.
        noteJudgeSucceeded(choice.assignment.profile.name, choice.assignment.model);
        return ruling;
      } catch (err) {
        // The ruling is not lost: name the pair as refusing to start, REMEMBER it so no later
        // ruling pays the same spawn, announce the hop, and let the walk hand the next account
        // over. `lastRefusal` keeps the final sentence honest.
        lastRefusal = err;
        dead.add(`${choice.assignment.profile.name}\u0000${choice.assignment.model}`);
        const what = err instanceof Error ? err.message : String(err);
        const detail = err as JudgeRunError;
        // A CAP IS HELD ON THE PAIR, not just remembered by the judge: the lanes' next spawns and
        // every later ruling walk past it until its reset, exactly as for a worker that hit it.
        if (detail.limit) {
          holdAccount(s, {
            lane: opts.lane,
            assignment: choice.assignment,
            limit: detail.limit,
            subject: opts.taskId,
            taskId: opts.taskId,
          });
        }
        noteJudgeFailed({
          profile: choice.assignment.profile.name,
          model: choice.assignment.model,
          err: what,
          kind: classifyJudgeRefusal(what),
          ...(detail.exitCode !== undefined ? { exitCode: detail.exitCode } : {}),
          durationMs: detail.durationMs ?? 0,
          lane: opts.lane,
          taskId: opts.taskId,
        });
        log(
          `judge: ${choice.assignment.profile.name} (${choice.assignment.model}) could not be run (${what})` +
            ` — retrying the ruling on the configured stand-in`,
        );
        s.activity.record({
          kind: 'system',
          lane: 'supervisor',
          text:
            `the judge could not be run as ${choice.assignment.profile.name} (${choice.assignment.model}) — ${what}; ` +
            'the configured stand-in is being asked instead',
        });
      }
      // One retry pass per step the lane's own chain has; the `broken` set only grows, so this
      // terminates the moment the walk has nothing left to hand over.
    } while (dead.size <= steps.length);
    throw lastRefusal;
  };
}

/**
 * ── SESSION CAPS ────────────────────────────────────────────────────────────────────────────────
 *
 * USER RULING, 2026-09-22: "we need to track session limit hit, then wait until it specified, then
 * continue, and not wait for N rounds. We also want to be able to fallback to another profile in
 * such case, if specified and allowed to be fallen back to."
 *
 * MEASURED 2026-09-21, 22:24–22:28, and the reason this exists: one account hit its session limit
 * and the harness read the CLI's sentence as a worker that had done nothing. In four minutes it
 * spawned run after run on six different tasks — `uppmbipx`, `gf5hiy5w`, `df7orkyk`, `7js4smjr`,
 * `coiceoh2`, `rxuvvl7j` — asked the judge (on the same capped account) twice per run, counted four
 * fruitless attempts each, and then parked a question on every one of them asking whether the TASK
 * was too big. Nothing was wrong with any of the six.
 *
 * THREE THINGS FOLLOW, and each is a departure from how every other failure is handled here:
 *
 *   1. THE HOLD IS ON THE ACCOUNT, not on the lane and not on the subject (unlike a refusal
 *      streak). Three lanes share one profile; a cap seen by the validate lane must stop the task
 *      lane's next spawn without either knowing the other exists. `session-limit.ts` keeps it.
 *   2. THE WAIT IS UNTIL THE STATED RESET — not a backoff, not a round count. This is the one wait
 *      in the harness with a real answer to "what is it for": at that instant the account works
 *      again. Nothing is counted against the task, no attempt is recorded, and no judge is asked.
 *   3. A FALLBACK RUNS ONLY IF CONFIGURED BOTH WAYS. Reconciling with the standing NO SILENT
 *      FALLBACK ruling (`model-refusal.ts`, 2026-09-21): configured and announced is the opposite
 *      of silent. Every stand-in run says on the lane's row whose budget it is spending and why.
 */

/* Why a lane skipped its spawn, when a cap is the reason, is per folder (`FolderSession.limitSkip`)
 * — handed to the supervisors so the row says "capped until 5pm" instead of their generic "no
 * profile bound". Cleared when it spawns. The HOLD itself is on the account, shared by every folder. */

/** Accounts already put in front of the user this session. The log and the feed carry every cap;
 *  the notification fires once per account, because the cap does not change while it holds. */
const limitsTold = new Set<string>();

/** The one-shot wake at the soonest reset. One timer for every hold: it re-arms itself each time a
 *  cap is recorded or a reset passes, so N capped accounts never mean N timers. */
let limitWake: null | ReturnType<typeof setTimeout> = null;

/** The one-shot wake at the soonest end of a time-boxed off switch — see `scheduleSwitchBackOn`. */
let switchBackWake: null | ReturnType<typeof setTimeout> = null;

/**
 * A STEP AHEAD OF THE RUNNING ONE IS BACK: STOP THE STAND-IN, CONTINUE ON THE BETTER STEP — see
 * `outrankingPick`. The stopped run's task stays `in_progress`, so the lane's next spawn is a
 * resume and `worker-sessions.ts` continues the same conversation on the returning pair. Task lane
 * only: triage and validate runs are never resumed, so stopping one would throw its work away.
 *
 * NOT MID-CHUNK — user message, 2026-10-13: "we should allow it to finish at least until it logs
 * next piece of work, so that another model could pick work from there". The switch is only marked
 * here; `switchAtProgressLog` makes it when the worker's next progress log lands. A run that ends
 * first ends on its own terms, and nothing is stopped.
 */
async function preemptStandIn(s: FolderSession): Promise<void> {
  await Promise.all(s.taskRuns.all().map(run => preemptRun(s, run)));
}

async function preemptRun(s: FolderSession, run: TaskRun): Promise<void> {
  if (run.pendingSwitch) return;
  const to = await stepAheadOf(run);
  // Re-read after the await: the run may have ended, or another one started, meanwhile.
  if (!to || !s.taskRuns.isLive(run) || run.pendingSwitch) return;
  run.pendingSwitch = true;
  const line = `the task lane will switch from ${run.assignment.profile.name} (${run.assignment.model}) to ${to.profile.name} (${to.model}), which is ahead of it in the chain and has budget again — waiting on the running worker's next progress log, so its current chunk is not lost`;
  log(`session limit [task] ${line}`);
  s.activity.record({ kind: 'lane', lane: 'task', taskId: shortTaskId(run.taskId), text: line });
}

/** The chain step ahead of a running task worker that has budget again, if any. */
async function stepAheadOf(run: TaskRun) {
  const profiles = loadProfiles();
  return outrankingPick({
    role: 'task',
    steps: stepsFor(loadLaneChains(), 'task'),
    profiles,
    disabledProfiles: loadDisabledProfiles(),
    signedOut: await signedOutSet(profiles),
    running: { profile: run.assignment.profile.name, model: run.assignment.model },
  });
}

/**
 * THE PENDING SWITCH LANDS ON THE NEXT PROGRESS LOG — see `preemptStandIn`. The step ahead is
 * checked again: capped again since, the switch is dropped and the stand-in keeps the task.
 */
async function switchAtProgressLog(
  s: FolderSession,
  step: NonNullable<WorkerUpdate['step']>,
  taskId: string | undefined,
): Promise<void> {
  const id = taskId ?? step.task;
  const run = id === undefined ? undefined : s.taskRuns.get(id);
  if (!run?.pendingSwitch || step.page !== 'progress') return;
  if (step.exit !== undefined && step.exit !== '0') return;
  run.pendingSwitch = false;
  const to = await stepAheadOf(run);
  if (!s.taskRuns.isLive(run)) return;
  const from = `${run.assignment.profile.name} (${run.assignment.model})`;
  if (!to) {
    const line = `the task lane keeps ${from}: the step ahead of it is out of budget again`;
    log(`session limit [task] ${line}`);
    s.activity.record({ kind: 'lane', lane: 'task', taskId: shortTaskId(run.taskId), text: line });
    return;
  }
  s.preempted.add(run.taskId);
  const line = `the task lane is stopping ${from} after its progress log: ${to.profile.name} (${to.model}) takes over and continues the same session from that log`;
  log(`session limit [task] ${line}`);
  s.activity.record({ kind: 'lane', lane: 'task', taskId: shortTaskId(run.taskId), text: line });
  void stopWorkersFor(run.taskId, 'task');
}

/**
 * WAKE THE LANES WHEN THE SOONEST ACCOUNT COMES BACK — the "then continue" half of the ruling, and
 * the reason nothing has to be pressed. Without it the lanes would still recover, on the 5-minute
 * unattended recheck, which is up to five minutes of a working account sitting idle.
 */
function scheduleLimitWake(): void {
  if (limitWake !== null) clearTimeout(limitWake);
  limitWake = null;
  const armed = limitHolds();
  const next = armed[0];
  if (!next) return;
  // +1s so the hold has definitely elapsed by the time `limitHold` is re-read; a wake that fires a
  // millisecond early would skip again and re-arm, which is harmless but pointless.
  limitWake = setTimeout(
    () => {
      limitWake = null;
      const still = limitHolds();
      // A lapsed recheck (a cap that named no reset) retries the lanes quietly: only a real reset is
      // feed news (`limitWakeNews`).
      const news = limitWakeNews(armed, still);
      log(`session limit wake: ${news ?? `recheck, ${still.length} hold(s) still live`}`);
      // Every open folder's lanes: the account is shared, so every folder was held by it.
      for (const s of sessions.values()) {
        for (const lane of ALL_ROLES) {
          if (s.limitSkip[lane] && !still.length) s.limitSkip[lane] = undefined;
        }
        if (news) s.activity.record({ kind: 'system', text: news });
        void preemptStandIn(s);
        retryLanes(s);
      }
      void queueSnapshotPush();
      // Another account may still be held, with a later reset: re-arm for it.
      scheduleLimitWake();
    },
    Math.max(1_000, next.until - Date.now() + 1_000),
  );
}

/**
 * A TIME-BOXED OFF SWITCH RUNS OUT — the "later enabled as soon as interval is over" half of the
 * 2026-09-25 message. The walk already reads an expired switch as ON (`loadDisabledProfiles`), so
 * this only makes the lanes look again at that instant rather than on the next unrelated nudge.
 * Pruning the expired entry rewrites settings, and the configuration listener does the rest: it
 * re-pushes the board, retries every lane and re-arms this timer for the next switch.
 */
function scheduleSwitchBackOn(): void {
  if (switchBackWake !== null) clearTimeout(switchBackWake);
  switchBackWake = null;
  void pruneExpiredOffSwitches();
  const next = nextSwitchBackOn(loadDisabledProfiles(), loadProfileOffUntil(), Date.now());
  if (next === undefined) return;
  // setTimeout overflows past 2^31-1 ms (~24.8 days) and fires at once; a capped wait just re-arms.
  switchBackWake = setTimeout(
    () => {
      switchBackWake = null;
      for (const s of sessions.values()) {
        s.activity.record({
          kind: 'system',
          text: 'a time-boxed account switch has run out — that account is on again and the lanes are looking',
        });
      }
      scheduleSwitchBackOn();
    },
    Math.min(2 ** 31 - 1, Math.max(1_000, next - Date.now() + 1_000)),
  );
}

/**
 * A RUN ENDED AND THE CLI SAID THE ACCOUNT IS OUT OF BUDGET — the read that used to be missing, and
 * the read that must happen BEFORE `reportModelRefusal` and before the judge. Returns the hold when
 * the output carries a cap, by which time it has been recorded against the profile, logged, put in
 * the feed, written onto the lane's row and (once per account) shown to the user with what they can
 * do about it. `undefined` means this run's emptiness is an ordinary emptiness and belongs to the
 * judge.
 *
 * What it deliberately does NOT do: touch `exitStreak`, ask the judge, or write anything onto the
 * task. Nothing was learned about the subject, so nothing is recorded against it.
 */
function reportSessionLimit(
  s: FolderSession,
  opts: {
    lane: WorkerRole;
    assignment: WorkerAssignment;
    text: string;
    /** The run's exit code (`WorkerResult.code`) — a claude run that exited 0 printed an answer. */
    code?: null | number;
    /** The cap the run's stderr named while it ran (`WorkerResult.limit`) — read first: it is the
     *  CLI's own error line, and the reason the run is over. */
    limit?: SessionLimit;
    /** `WorkerResult.ended` — stderr's last lines, where opencode prints "Model is unavailable". */
    ended?: string;
    subject?: string;
    taskId?: string;
  },
): undefined | 'held' | 'rerouted' {
  const limit =
    opts.limit ??
    limitInStdout(opts.text, { backend: opts.assignment.profile.backend, code: opts.code }) ??
    modelUnavailable({ stdoutTail: opts.text, ended: opts.ended });
  if (!limit) return undefined;
  // THE NEXT STEP TAKES OVER NOW — user message, 2026-09-25: "If a model runs out of tokens, the
  // other model should take over right away." `rerouted` sends the lane straight round to the
  // stand-in; `held` is the chain out of steps, and `scheduleLimitWake` resumes it at the reset.
  const rerouted = holdAccount(s, { ...opts, limit }).standIn;
  // A model outage with no step left to take over leaves a note on the task, so the run that died
  // is visible there and not an empty result (`unavailableTaskNote`).
  if (!rerouted && limit.kind === 'unavailable' && opts.taskId) {
    void noteUnavailable(s, { lane: opts.lane, assignment: opts.assignment, taskId: opts.taskId });
  }
  return rerouted ? 'rerouted' : 'held';
}

/** Write `unavailableTaskNote` onto the task, once per task+model for this session. */
async function noteUnavailable(
  s: FolderSession,
  opts: { lane: WorkerRole; assignment: WorkerAssignment; taskId: string },
): Promise<void> {
  const key = `${opts.taskId}\u0000${opts.assignment.profile.name}\u0000${opts.assignment.model}`;
  if (unavailableNoted.has(key)) return;
  unavailableNoted.add(key);
  const note = unavailableTaskNote({
    lane: opts.lane,
    profile: opts.assignment.profile.name,
    model: opts.assignment.model,
  });
  try {
    await runGuide(['step', JSON.stringify({ page: 'enrich', task: opts.taskId, note })], {
      root: s.root,
      timeoutMs: 30_000,
      caller: 'supervisor',
    });
  } catch (err) {
    log(`could not note the model outage on ${opts.taskId}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Task+model pairs already given `unavailableTaskNote` — one note per outage, not one per retry. */
const unavailableNoted = new Set<string>();

/** The half of `reportSessionLimit` that acts, shared with the judge's own cap (`verdict.limited`):
 *  a cap the JUDGE ran into is a cap on that account just the same, and holding it is what stops
 *  the next run from asking the same dead account for a ruling. */
function holdAccount(
  s: FolderSession,
  opts: {
    lane: WorkerRole;
    assignment: WorkerAssignment<LaneRole>;
    limit: SessionLimit;
    subject?: string;
    taskId?: string;
  },
): { hold: LimitHold; standIn: boolean } {
  const profile = opts.assignment.profile.name;
  const hold = noteSessionLimit({
    profile,
    model: opts.assignment.model,
    limit: opts.limit,
    capsSpanModels: backendFor(opts.assignment.profile).capsSpanModels,
  });
  // What would run in its place, if the user has said one may — resolved here so the log, the feed
  // and the row all name the same stand-in the next spawn will actually pick.
  const stand = pickFor({
    role: opts.lane,
    steps: stepsFor(loadLaneChains(), opts.lane),
    profiles: loadProfiles(),
    fallback: activeProfile(),
    offers: rosterOffers,
    disabledProfiles: loadDisabledProfiles(),
  });
  const fallbackTo = stand.assignment
    ? `${stand.assignment.profile.name} (${stand.assignment.model})`
    : undefined;
  const line = sessionLimitLine({
    lane: opts.lane,
    profile,
    model: opts.assignment.model,
    hold,
    subject: opts.subject ? shortTaskId(opts.subject) : undefined,
    fallbackTo,
  });
  log(`session limit [${opts.lane}] ${line} — it answered "${hold.limit.raw}"`);
  s.activity.record({
    // `system`, not `worker`: no worker did this and no worker is being described. The harness is
    // stating a fact about an account.
    kind: 'system',
    lane: opts.lane,
    taskId: shortTaskId(opts.taskId),
    text: line,
  });
  // EVERY lane bound to this account, not just the one that found out — in every open folder.
  // That is the whole point of holding the account: the others would otherwise spawn into the
  // same wall within seconds.
  const assignments = buildAssignments();
  for (const open of sessions.values()) {
    for (const lane of ALL_ROLES) {
      if (assignments[lane]?.profile.name !== profile) continue;
      open.limitSkip[lane] = stand.assignment ? undefined : (stand.reason ?? line);
      open.laneReasons[lane] = open.limitSkip[lane];
    }
  }
  if (!limitsTold.has(profile)) {
    limitsTold.add(profile);
    void vscode.window
      .showWarningMessage(sessionLimitAdvice(hold, fallbackTo), 'Show the board')
      .then(picked => {
        if (picked) showHarness();
      });
  }
  scheduleLimitWake();
  void queueSnapshotPush();
  void timeCap(opts.assignment, opts.limit);
  return { hold, standIn: stand.assignment !== undefined };
}

/**
 * THE CLI NAMED NO RESET, SO ITS BACKEND IS ASKED FOR ONE (`AgentBackend.capReset`). Runs AFTER the
 * hold is taken and changes only its clock: a cap the CLI stated is a cap whether or not anyone can
 * time it, so every failure here is silent and leaves the 15-minute re-ask in place. Only when the
 * CLI gave no instant of its own — a stated reset must not be overwritten by a measured one.
 */
async function timeCap(assignment: WorkerAssignment<LaneRole>, limit: SessionLimit): Promise<void> {
  if (limit.resetsAt !== undefined) return;
  const backend = backendFor(assignment.profile);
  const bin = findBin(backend);
  const reset = bin ? await backend.capReset?.(assignment.model, bin) : undefined;
  if (!reset) return;
  const profile = assignment.profile.name;
  // Nothing may be resurrected: if the hold has already gone (the reset passed, or the user cleared
  // it), re-noting the cap here would hold an account nobody has seen fail since.
  if (!limitHold(profile, assignment.model)) return;
  // No time exists to read: the recheck stands, and the hold's own words say why.
  if ('why' in reset) {
    noteSessionLimit({
      profile,
      model: assignment.model,
      capsSpanModels: backendFor(assignment.profile).capsSpanModels,
      limit: { ...limit, raw: `${limit.raw} — ${reset.why}` },
    });
    log(`session limit [${profile}] ${assignment.model}: ${reset.why}`);
    void queueSnapshotPush();
    return;
  }
  const hold = noteSessionLimit({
    profile,
    model: assignment.model,
    capsSpanModels: backendFor(assignment.profile).capsSpanModels,
    // The label is what the ROW prints beside the live countdown, so it says where the time came
    // from rather than restating a number that is already ticking two words to its left.
    limit: { ...limit, resetsAt: reset.at, resetLabel: reset.label },
  });
  log(
    `session limit [${profile}] the CLI gave no reset time, its backend did: ` +
      `${assignment.model} is back at ${new Date(hold.until).toISOString()}`,
  );
  scheduleLimitWake();
  void queueSnapshotPush();
}

/**
 * A RUN ENDED AND THE CLI SAID NOBODY IS SIGNED IN — the expired-token twin of
 * `reportSessionLimit`, read in the same place and before anything downstream turns it into a
 * statement about the TASK. `true` means this run's emptiness was an account, not a subject.
 *
 * The CLI's own refusal is better evidence than a probe, so it is written straight into the auth
 * cache (`note`): the very next spawn's `runnableFor` sees the account as out and takes the
 * configured stand-in instead of spawning into the same wall. The entry ages out like any other
 * probe, so a sign-in the user does in the meantime is picked up without anything being pressed.
 *
 * Only for a backend whose sign-in state this harness can hold (`AgentBackend.auth`). Any other
 * run that prints an auth error still reaches the judge.
 */
function reportSignedOut(
  s: FolderSession,
  opts: {
    lane: WorkerRole;
    assignment: WorkerAssignment;
    text: string;
    subject?: string;
    taskId?: string;
  },
): boolean {
  const auth = authFor(opts.assignment.profile.backend);
  if (!auth) return false;
  const refusal = lockedOutReply(opts.text);
  if (!refusal) return false;
  const profile = opts.assignment.profile.name;
  const dir = opts.assignment.profile.configDir ?? '';
  auth.note(dir, { state: 'out' });
  invalidateConfigSection();
  const line =
    `the ${opts.lane} lane's account ${profile} is signed out` +
    `${opts.subject ? ` on ${shortTaskId(opts.subject)}` : ''}, so nothing about the ` +
    `${opts.subject ? 'task' : 'work'} is in question; the lane looks again for a configured ` +
    'fallback account, and asks for a sign-in when there is none';
  log(`signed out [${opts.lane}] ${line} — it answered "${refusal}"`);
  // `system`, not `worker`: no worker did this, and none is being described.
  s.activity.record({
    kind: 'system',
    lane: opts.lane,
    taskId: shortTaskId(opts.taskId),
    text: line,
  });
  // EVERY lane on that account, in every open folder, not just the one that found out — the same
  // reason the cap holds the whole profile: the others would spawn into the same refusal within
  // seconds.
  const assignments = buildAssignments();
  for (const open of sessions.values()) {
    for (const lane of ALL_ROLES) {
      if (assignments[lane]?.profile.name === profile) open.laneReasons[lane] = line;
    }
  }
  // LOOK AGAIN AT ONCE, which is the "retry the same task under the fallback" half: the next pass
  // through `runnableFor` either picks the stand-in or stops with a sentence saying there is none.
  retryAllLanes();
  void queueSnapshotPush();
  return true;
}

/**
 * WHICH ACCOUNTS ARE SIGNED OUT RIGHT NOW, as a predicate `pickFor` can ask of any profile
 * in a chain. Every profile that can be signed out is probed in one round rather than one at a time, because the
 * walk may reach any of them and the probes share a 60-second cache (`auth-status.ts`).
 *
 * ONLY A PROBE THAT SAYS "out" COUNTS. `unknown` — a CLI that could not be run, an answer this
 * harness will not guess at — leaves the profile in the chain, exactly as `signedOutReason` leaves
 * a lane running: the one thing worse than a dead spawn is stepping over a working account.
 */
async function signedOutSet(profiles: Profile[]): Promise<(profile: Profile) => boolean> {
  const out = new Set<string>();
  await Promise.all(
    profiles.map(async p => {
      const auth = authFor(p.backend);
      if (auth && (await auth.get(p.configDir ?? '')).state === 'out') out.add(p.name);
    }),
  );
  return profile => out.has(profile.name);
}

/**
 * WHAT A LANE MAY ACTUALLY RUN RIGHT NOW — the one decision point every lane's spawn goes through,
 * and the place all three facts about an ACCOUNT that make spawning pointless are answered: it is
 * out of budget, it is switched off, or its credentials have expired. Each is cheaper to check than
 * to discover from a dead run, and each one now walks the SAME configured fallback chain.
 *
 * THE EXPIRED-TOKEN HALF IS NEW — user message, 2026-09-22: "if some task of harness dies due to
 * profile token expiration, we may try to continue same session with another profile, if fallback
 * is valid." This used to be a flat refusal (`signedOutReason`) sitting IN FRONT of the walk, so a
 * lane whose account had expired stopped dead with a configured stand-in a line away. The refusal
 * is now the last hop of the chain rather than the first answer, and `signedOutReason` is left to
 * the one caller that still needs a sentence rather than a choice.
 *
 * `undefined` means nothing may run and `limitSkip[lane]` says why, in one sentence, on the row.
 * Anything else is the assignment to spawn with — the bound one when its account is free, or the
 * configured stand-in, which is ANNOUNCED here and never just quietly used.
 */
async function runnableFor(
  s: FolderSession,
  lane: WorkerRole,
  assignment: WorkerAssignment,
): Promise<undefined | { assignment: WorkerAssignment; trace: ChainStepView[] }> {
  const profiles = loadProfiles();
  const walk = {
    role: lane,
    steps: stepsFor(loadLaneChains(), lane),
    profiles,
    fallback: activeProfile(),
    offers: rosterOffers,
    disabledProfiles: loadDisabledProfiles(),
    signedOut: await signedOutSet(profiles),
  };
  const choice = pickFor(walk);
  // The same walk with a state per step, from the same inputs at the same instant — what the lane
  // row paints for as long as the worker this pick starts is the lane's latest (`runTraces`).
  const trace = chainTrace(walk);
  // Nothing happened: the bound pair can serve. The common case, and it says nothing at all.
  //
  // READ OFF `why`, NOT OFF `hold`. A cap is not the only thing that moves an assignment — a bound
  // profile the user has SWITCHED OFF is stepped over with no hold anywhere, and keying off `hold`
  // made that hop silent (against the 2026-09-21 no-silent-fallback ruling) and, when the chain ran
  // out, returned `undefined` with `limitSkip[lane]` cleared, so the lane stopped without a word on
  // its row. `why` is the flag for "the bound pair could not serve", whatever the reason was.
  if (!choice.why) {
    s.limitSkip[lane] = undefined;
    return choice.assignment && { assignment: choice.assignment, trace };
  }
  const what = choice.why === 'cap' ? 'session limit' : 'fallback';
  if (!choice.assignment) {
    s.limitSkip[lane] = choice.reason;
    s.laneReasons[lane] = choice.reason;
    s.runTraces[lane] = undefined;
    log(`${what} [${lane}] ${choice.reason}`);
    return undefined;
  }
  s.limitSkip[lane] = undefined;
  // ONE LINE PER STAND-IN RUN, not one per cap: which account is being spent, on whose behalf, and
  // that the user configured it. This is the sentence that keeps a fallback from being silent.
  // A switched-off step is the user's own choice, not news: its hop is not logged (user ask, 2026-11-16).
  if (choice.why === 'switchedOff') return { assignment: choice.assignment, trace };
  const line = `the ${lane} lane is running ${choice.assignment.profile.name} (${choice.assignment.model}) instead of ${choice.fellBackFrom} — ${choice.reason}`;
  log(`${what} [${lane}] ${line}`);
  s.activity.record({ kind: 'lane', lane, text: line });
  return { assignment: choice.assignment, trace };
}

/*
 * Consecutive runs that ended with NOTHING, per lane and subject (`FolderSession.exitStreak`).
 * Reset the moment a run on that subject does work, so it counts a back-to-back loop and not a
 * long task worked in sessions.
 *
 * It exists for the judge, not for the lane: nothing here is a budget and nothing is ever
 * abandoned for exceeding it. The judge is simply told which run this is, because "hand it back
 * and try again" is a fair ruling on the first pass and an admission of a loop on the fifth.
 */

/** That subject moved: whatever streak it had is over. */
function clearExitStreak(s: FolderSession, lane: WorkerRole, subject: string): void {
  s.exitStreak.delete(`${lane}:${subject}`);
  s.sameWayExits.delete(`${lane}:${subject}`);
  clearServerErrors(`${lane}:${subject}`);
  clearOverloads(`${lane}:${subject}`);
}

/**
 * A RUN THE API KILLED WITH A 529 IS NOT A RUN THAT DID NOTHING — see `api-overload.ts`.
 *
 * `undefined`: not a 529, the run goes on to the refusal read and the judge as before. `retry`:
 * logged, put in the feed and on the lane's row, and the caller answers `crashed` — a pause, then
 * the same subject again, no attempt counted, no judge. `infrastructure`: the tries are used up,
 * and the caller passes it to the judge as `ExitFacts.overloaded`.
 */
function reportOverload(
  s: FolderSession,
  opts: { lane: WorkerRole; result: WorkerResult; subject: string; taskId?: string },
): undefined | { retry: true } | { retry: false; infrastructure: NonNullable<ExitFacts['overloaded']> } {
  const reading = readOverload(opts.result, `${opts.lane}:${opts.subject}`);
  if (!reading) return undefined;
  const line = overloadLine({ lane: opts.lane, subject: shortTaskId(opts.subject), streak: reading.streak });
  log(`supervisor [${opts.lane}] ${line}`);
  s.activity.record({ kind: 'system', lane: opts.lane, taskId: shortTaskId(opts.taskId), text: line });
  s.laneReasons[opts.lane] = reading.retry
    ? `the last run died on the API's 529 (overloaded) — retrying, ${reading.streak} of the tries used`
    : `infrastructure failure: ${reading.streak} runs in a row died on the API's 529 (overloaded) — the supervisor is ruling on it`;
  void queueSnapshotPush();
  return reading.retry ? { retry: true } : { retry: false, infrastructure: { streak: reading.streak } };
}

/**
 * Refusals already put in front of the user this session, keyed lane + model + category. The log
 * and the feed carry EVERY refusal; the modal notification is shown once per distinct refusal,
 * because the second identical popup teaches nobody anything and gets dismissed unread.
 */
const refusalsTold = new Set<string>();

/**
 * STOPPED BY YOU IS NOT A STALL. USER RULING, 2026-09-22: the judge does not step in when the lanes
 * were stopped by hand. A worker SIGTERMed by "Stop workers" — or one still running when spawning
 * was paused — comes back with the same empty footprint as a run that went nowhere, and everything
 * downstream would then be a ruling about the TASK: a handoff note, a split, or a question parked
 * on a row the user only wanted to stop touching.
 *
 * The run says nothing, so nothing is claimed about it: `exitStreak` is left exactly as it was,
 * neither counted nor cleared, and the tracker is not written to. The lane is stopped anyway, so
 * `skipped` is what the caller returns.
 */
function stoppedByUser(s: FolderSession, lane: WorkerRole, subject: string): boolean {
  if (!s.paused) return false;
  const line = `${lane}: the run on ${shortTaskId(subject)} came back with nothing AFTER you stopped the lanes — nothing is judged and nothing is written on the task`;
  log(line);
  s.activity.record({ kind: 'lane', lane, taskId: shortTaskId(subject), text: line });
  return true;
}

/**
 * A RUN THE NETWORK KILLED IS NOT A RUN THAT DID NOTHING — see `network-down.ts`.
 *
 * Read on EVERY run, worked or not, because the first run that gets through is what says the
 * network is back. The change is logged and put in the feed once each way, and the board is
 * repainted so its Offline line appears and goes. True: this run died on the network,
 * and the caller answers its lane's retry-after-a-wait without judging or writing anything.
 */
function reportNetwork(s: FolderSession, lane: WorkerRole, result: WorkerResult, taskId?: string): boolean {
  const before = offlineSince();
  const reading = readNetwork(result);
  if (reading.change) {
    const line = networkLine(reading.change, lane, before === undefined ? undefined : Date.now() - before);
    log(`supervisor [${lane}] ${line}`);
    s.activity.record({ kind: 'system', lane, taskId: shortTaskId(taskId), text: line });
    void queueSnapshotPush();
  }
  if (reading.offline) s.laneReasons[lane] = 'offline — the model API cannot be reached; retrying by itself until the network is back';
  return reading.offline;
}

/**
 * A RUN OPENCODE'S SERVER FAILED IS NOT A RUN THAT DID NOTHING — see `server-error.ts`.
 *
 * Returns the crash when the output carries one, by which time it has been logged, put in the
 * feed, and written onto the lane's row; once the streak reaches `SERVER_ERRORS_BEFORE_THE_PAUSE`
 * it is also shown to the user as an infrastructure failure. `undefined` means the run's silence is
 * an ordinary silence, goes on to the refusal read and the judge, and RESETS the streak.
 *
 * `pause` is what the caller acts on: false retries after a short wait (`crashed`), true pauses on
 * the subject (`serverDown`); neither is counted as an attempt by the lane. Neither
 * asks the judge, touches `exitStreak` or writes anything to the tracker.
 */
function reportServerError(
  s: FolderSession,
  opts: {
    lane: WorkerRole;
    assignment: WorkerAssignment;
    result: WorkerResult;
    subject?: string;
    taskId?: string;
  },
): undefined | { pause: boolean } {
  const crash = runServerError(opts.result);
  const streakKey = `${opts.lane}:${opts.subject ?? 'unknown'}`;
  if (!crash) {
    clearServerErrors(streakKey);
    return undefined;
  }
  const streak = countServerError(streakKey);
  const pause = streak >= SERVER_ERRORS_BEFORE_THE_PAUSE;
  const line = serverErrorLine({
    lane: opts.lane,
    subject: opts.subject ? shortTaskId(opts.subject) : undefined,
    ref: crash.ref,
    streak,
  });
  log(`supervisor [${opts.lane}] ${line}`);
  s.activity.record({ kind: 'system', lane: opts.lane, taskId: shortTaskId(opts.taskId), text: line });
  const model = opts.assignment.model || opts.assignment.profile.name;
  s.laneReasons[opts.lane] = pause
    ? `infrastructure failure: ${streak} runs in a row died on opencode's "Unexpected server error" (${model}) — the lane is pausing on this subject`
    : `the last run died on opencode's "Unexpected server error" (${model}) — retrying`;
  if (pause && streak === SERVER_ERRORS_BEFORE_THE_PAUSE) {
    const ref = crash.ref ? ` Last ref: ${crash.ref}.` : '';
    void vscode.window
      .showWarningMessage(
        `Progress: infrastructure failure — ${streak} ${opts.lane} runs in a row died on opencode's "Unexpected server error" before getting a turn (${model}). ` +
          `The task is untouched and was not judged; the lane pauses on it and tries again later.${ref}`,
        'Show the board',
      )
      .then(picked => {
        if (picked) showHarness();
      });
  }
  void queueSnapshotPush();
  return { pause };
}

/**
 * A RUN THE PROVIDER REFUSED IS NOT A RUN THAT DID NOTHING — see `model-refusal.ts` for the
 * measurement and for why no fallback model is tried here.
 *
 * Returns the refusal when the output carries one, and by then it has already been logged, put in
 * the activity feed, written onto the lane's row and (once per distinct refusal) shown to the user
 * with what they can do about it. `undefined` means the run's silence is an ordinary silence and
 * belongs to the judge — and it also RESETS the streak, because the requests are getting through.
 *
 * `judge` is the one thing the caller has to act on: false (the ordinary case) means the lane goes
 * round at once and the judge is not told, true means this subject has been refused
 * `REFUSALS_BEFORE_THE_JUDGE` times running and the judge rules on it after all — with `facts`
 * telling it what actually happened. See `model-refusal.ts` for both rulings.
 *
 * What it deliberately does NOT do: touch `exitStreak` or write anything to the tracker itself.
 */
function reportModelRefusal(
  s: FolderSession,
  opts: {
    lane: WorkerRole;
    assignment: WorkerAssignment;
    result: WorkerResult;
    subject?: string;
    taskId?: string;
  },
): undefined | { refusal: ModelRefusal; judge: boolean; facts: NonNullable<ExitFacts['refused']> } {
  const refusal = detectModelRefusal(opts.result.stdoutTail);
  // The streak is per lane AND subject: a model that refuses one task's brief is usually serving
  // every other lane and every other subject at the same time.
  const streakKey = `${opts.lane}:${opts.subject ?? 'unknown'}`;
  if (!refusal) {
    clearModelRefusals(streakKey);
    return undefined;
  }
  const streak = countModelRefusal(streakKey);
  const model = opts.assignment.model || opts.assignment.profile.name;
  const line = modelRefusalLine({
    lane: opts.lane,
    model,
    refusal,
    subject: opts.subject ? shortTaskId(opts.subject) : undefined,
    streak,
  });
  log(`supervisor [${opts.lane}] ${line}`);
  s.activity.record({
    // `system` is the feed's word for "the harness itself, not a worker" — which is exactly whose
    // statement this is: no worker ran.
    kind: 'system',
    lane: opts.lane,
    taskId: shortTaskId(opts.taskId),
    text: line,
  });
  s.laneReasons[opts.lane] = `the ${opts.lane} lane's model (${model}) refused the brief — ${
    refusal.category ?? 'blocked by the provider'
  }; nothing was retried on another model`;
  const key = `${opts.lane}:${model}:${refusal.category ?? 'unknown'}`;
  if (!refusalsTold.has(key)) {
    refusalsTold.add(key);
    void vscode.window
      .showWarningMessage(modelRefusalAdvice({ lane: opts.lane, model, refusal }), 'Show the board')
      .then(picked => {
        if (picked) showHarness();
      });
  }
  void queueSnapshotPush();
  return {
    refusal,
    judge: streak >= REFUSALS_BEFORE_THE_JUDGE,
    facts: { streak, category: refusal.category, model, requestId: refusal.requestId },
  };
}

/**
 * A WORKER CAME BACK HAVING DONE NOTHING — the second event the judge rules on, and the one the
 * lanes used to answer by themselves.
 *
 * The history is worth keeping because the mistake was made twice. First the lanes counted: three
 * fruitless runs and the lane latched `held` until a human pressed a button. Then they waited: a
 * backoff that grew 5s, 10s, 20s… and never gave up. The user threw out both, the second one on
 * 2026-09-21 — "what is the backoff for? What does it decide at all? Skip some time so that —
 * what?" — and the objection is unanswerable. A run that did nothing leaves the task exactly as it
 * was; the next worker gets the same context and walks into the same wall, whether it starts now or
 * in five minutes. The delay bought nothing but delay.
 *
 * What changes the next run is CONTEXT, and there is already something that can write it: the
 * judge. It reads the dead run's transcript, its step calls and the task itself, and it rules —
 * hand it back, decompose it, or freeze it for the user — with a handoff note pushed onto the task
 * either way. The note is the point: it is the first thing the next worker reads.
 *
 * Returns what the LANE should do: `retry` when a ruling was applied (the next attempt is now a
 * different attempt), `wait` when no ruling could be had at all and the lane should look again
 * later — the only place a plain delay survives.
 */
async function ruleOnStalledExit(
  s: FolderSession,
  opts: {
    lane: WorkerRole;
    /** What the run was dispatched for: a task id, or a message id for triage. */
    subject: string;
    /** The task to act on, absent for a triage run (it holds a message, which has no context to
     *  enrich, nothing to split and nothing to freeze). */
    taskId?: string;
    result: WorkerResult;
    backend: Profile['backend'];
    /** The run's `CLAUDE_CONFIG_DIR`, where its transcript is — see `transcriptHints`. */
    configDir?: string;
    judge?: (prompt: string) => Promise<string>;
    /** WHOSE ACCOUNT the judge runs on — so a cap the JUDGE hit is held against the right profile.
     *  It is usually not this lane's: the judge runs its own lane's chain (`judgeAssignment`). */
    judgeAssignment?: WorkerAssignment<LaneRole>;
    /** The state the tracker must still be in for the ruling to apply — the task lane holds
     *  `in_progress`, the validate lane `validating`. */
    held: 'in_progress' | 'validating';
    /** Set only when the runs were REFUSED rather than fruitless, and only once retrying has stopped
     *  working — see `reportModelRefusal` and `ExitFacts['refused']`. */
    refused?: NonNullable<ExitFacts['refused']>;
    /** Set only when the API killed the runs with a 529 and the retries are used up — see
     *  `reportOverload` and `ExitFacts['overloaded']`. */
    overloaded?: NonNullable<ExitFacts['overloaded']>;
  },
): Promise<'retry' | 'wait'> {
  const { lane, result, taskId } = opts;
  // A RUN WHOSE TASK MOVED ON IS NOT A RUN THAT DID NOTHING. The lane stops its worker the instant
  // the task leaves the held state (`stopWorker`), and that SIGTERM lands while the worker's own
  // `guide step` complete is still finishing — after the tracker wrote it, before the step log was
  // teed. The footprint then reads `logged` for a finished task. MEASURED 2026-09-26 on
  // task:lj1d7mjpijtm43pt6r9r: the complete exited 137, the task went to validating, and a judge
  // was spawned, left a handoff note and parked a finding about a run that had done its work. 34 of
  // 128 exit rulings in the log had stood down afterwards for exactly this. So it is asked FIRST.
  if (taskId && !(await stillHeld(s, taskId, opts.held))) {
    log(
      `supervisor stands down on ${shortTaskId(taskId)} — it left ${opts.held} before the ${lane} run was judged`,
    );
    clearExitStreak(s, lane, opts.subject);
    return 'retry';
  }
  const { exitStreak } = s;
  const key = `${lane}:${opts.subject}`;
  const attempt = (exitStreak.get(key) ?? 0) + 1;
  exitStreak.set(key, attempt);
  s.activity.record({
    kind: 'lane',
    lane,
    taskId: shortTaskId(taskId),
    // The refused case says what really happened: "the worker returned having done nothing" is a
    // sentence about a worker that ran, and no worker ran.
    text: opts.refused
      ? `the ${lane} lane's requests have been refused by the provider ${opts.refused.streak} times in a row on this subject — the supervisor is being asked to rule on it`
      : opts.overloaded
        ? `infrastructure failure: the ${lane} run died on the API's 529 (overloaded), ${opts.overloaded.streak} tries in a row — the supervisor is reading its work log to decide what the next run gets`
        : `the ${lane} worker returned having done nothing${attempt > 1 ? ` (${attempt} in a row)` : ''} — the supervisor is reading the run to decide what the next one gets`,
  });
  void queueSnapshotPush();
  // On disk before the judge is asked: the run dir, and the stderr.log in it, is already gone.
  log(`supervisor [${lane}] the run on ${shortTaskId(opts.subject)} ${result.ended}`);

  // UNDER SUPERVISION, AND SAID SO. Asking the judge takes as long as it takes (up to seven
  // minutes), and until 2026-09-21 the board painted the lane exactly as it had been painted while
  // the worker ran: a green dot over a process that had already exited. The lane is between runs
  // and somebody is reading the last one — that is its own thing, and the row now carries it.
  s.supervised[lane] = {
    since: new Date().toISOString(),
    quietMs: 0,
    ended: true,
    judging: true,
    note: opts.overloaded
      ? `the ${lane} run died on the API's 529 (overloaded) — reading its work log to decide what the next one gets`
      : `the ${lane} worker came back having done nothing — reading the run to decide what the next one gets`,
  };
  void queueSnapshotPush();

  const { taskView, taskViewWhy } = taskId ? await readTaskView(s, taskId) : {};
  if (taskView) s.supervisedContext[lane] = taskView;
  const verdict = await ruleOnExit(
    {
      role: lane,
      footprint: result.footprint,
      steps: result.steps,
      stdoutTail: result.stdoutTail,
      ended: result.ended,
      runningMs: result.durationMs,
      attempt,
      backend: opts.backend,
      cwd: s.root,
      taskView,
      taskViewWhy,
      transcripts: transcriptHints({
        backend: opts.backend,
        cwd: s.root,
        startedAt: Date.now() - result.durationMs,
        configDir: opts.configDir,
        recorded: recordedSession(s.root, lane, opts.subject),
      }),
      transcriptStore: transcriptStore({
        backend: opts.backend,
        cwd: s.root,
        configDir: opts.configDir,
      }),
      refused: opts.refused,
      overloaded: opts.overloaded,
    },
    {
      judge: opts.judge,
      // THE JUDGE'S OWN WORDS, ON DISK. They were nowhere until 2026-09-21, and a judge answering
      // in prose was indistinguishable from a judge that never ran — see `ruleOnExit`.
      onRaw: note => {
        log(`supervisor [${lane}] judge: ${note}`);
      },
    },
  );
  log(`supervisor [${lane}] on an ended run: ${verdict.action} — ${verdict.reason}`);
  // THE JUDGE ITSELF WAS OUT OF BUDGET. The ruling is a `wait` with the cap attached, and nothing
  // was decided about the subject — so the attempt this call just counted is retracted, the JUDGE's
  // account goes on hold (not this lane's, which may be a different one entirely), and the lane is
  // told to wait rather than to serve the same subject into the same dead judge.
  if (verdict.limited) {
    if (attempt <= 1) exitStreak.delete(key);
    else exitStreak.set(key, attempt - 1);
    if (opts.judgeAssignment) {
      holdAccount(s, {
        lane,
        assignment: opts.judgeAssignment,
        limit: verdict.limited,
        subject: opts.subject,
        taskId,
      });
    }
    s.activity.record({
      kind: 'lane',
      lane: 'supervisor',
      taskId: shortTaskId(taskId),
      text: verdict.reason,
    });
    clearSupervision(s, lane);
    void queueSnapshotPush();
    return 'wait';
  }
  // THE JUDGE ITSELF COULD NOT BE RUN, which is an ACCOUNT fact, not a subject fact — the same
  // shape as the cap above. The attempt this call just counted is retracted, the ruling is a
  // `wait`, and the pairs that refused were already remembered by `judgeFor` (`judge-audit.ts`),
  // so the next ruling walks past them instead of paying the dead spawn again.
  if (verdict.judgeRefused) {
    if (attempt <= 1) exitStreak.delete(key);
    else exitStreak.set(key, attempt - 1);
    s.activity.record({
      kind: 'lane',
      lane: 'supervisor',
      taskId: shortTaskId(taskId),
      text: verdict.reason,
    });
    clearSupervision(s, lane);
    void queueSnapshotPush();
    return 'wait';
  }
  // The ruling is in; what is left is applying it, which is this host's own work and not a wait.
  if (s.supervised[lane]?.ended)
    s.supervised[lane] = { ...s.supervised[lane], judging: false, note: verdict.reason };
  s.activity.record({
    kind: 'lane',
    lane: 'supervisor',
    taskId: shortTaskId(taskId),
    text: `${verdict.judged ? 'the supervisor read the run and ruled' : 'the supervisor ruled'} on the ${lane} worker: ${verdict.reason}`,
  });

  // ASKED AGAIN, because the judge took minutes and the task could have moved on meanwhile. The
  // check above ran before the judge; `onSupervisorStop` checks again, but only AFTER the handoff
  // below. MEASURED 2026-09-26 on task:y0khk85nmrh1f7b1zs70: a note saying the run "did no actual
  // work" landed on a task already `done` with a full work log, one second before the log said the
  // supervisor stood down. Nothing of the ruling is written onto a task this run no longer holds.
  if (taskId && !(await stillHeld(s, taskId, opts.held))) {
    log(
      `supervisor stands down on ${shortTaskId(taskId)} — it changed state while the run was being judged`,
    );
    clearExitStreak(s, lane, opts.subject);
    clearSupervision(s, lane);
    void queueSnapshotPush();
    return 'retry';
  }

  // THE HANDOFF. Written before anything else, so it is on the task whatever happens to it next —
  // a released task carries it to the next worker, a split carries it to the parts, a frozen one
  // carries it to the user reading the question. This is the whole reason the judge is asked here.
  if (verdict.note && taskId) {
    try {
      await runGuide(
        ['step', JSON.stringify({ page: 'enrich', task: taskId, note: verdict.note })],
        { root: s.root, timeoutMs: 30_000, caller: 'supervisor' },
      );
      s.activity.record({
        kind: 'system',
        lane: 'supervisor',
        taskId: shortTaskId(taskId),
        text: `the supervisor left the next worker a handoff on ${shortTaskId(taskId)}: ${verdict.note}`,
      });
    } catch (err) {
      log(
        `supervisor could not add context to ${taskId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  await parkSupervisorFinding(s, lane, taskId, verdict.finding);

  void queueSnapshotPush();
  // BELT AND BRACES. `ruleOnExit` does not return `wait` any more — an unreadable judge is asked
  // again and then ruled on by the harness itself (user, 2026-09-21: "this must be impossible") —
  // so this is unreachable by construction and kept only so that a future verdict this host does
  // not understand degrades into a re-look rather than into a silent no-op.
  if (verdict.action === 'wait') {
    clearSupervision(s, lane);
    return 'wait';
  }

  // THE SAME DEATH TWICE IS NOT A ONE-OFF. Counted only here, once a ruling was actually made — the
  // out-of-budget and unrunnable-judge branches above decided nothing about the subject.
  const sameWay = countSameWay(s.sameWayExits, key, result.ended);
  const repeated =
    verdict.action === 'release' &&
    taskId !== undefined &&
    sameWay >= SAME_WAY_EXITS_BEFORE_THE_USER;
  if (repeated) {
    log(
      `supervisor [${lane}] ${shortTaskId(taskId)} ended "${endedWay(result.ended)}" ${sameWay} runs in a row — parked for the user instead of released`,
    );
  }
  s.pendingSplit[lane] = verdict.action === 'split' ? verdict.parts : undefined;
  s.pendingFreeze[lane] = repeated
    ? sameWayQuestion({
        title: taskHeadline(taskView),
        way: endedWay(result.ended),
        ended: result.ended,
        count: sameWay,
        reason: verdict.reason,
      })
    : verdict.action === 'stop'
      ? (verdict.question ?? defaultFreeze(verdict.reason, taskView))
      : undefined;
  // The same applier the silence half uses once its worker is gone — and this worker is gone by
  // construction, which is what this whole path is about.
  await onSupervisorStop(
    s,
    {
      lane,
      taskId,
      reason: verdict.reason,
      release: verdict.action === 'release' && !repeated,
    },
    opts.held,
  );
  clearSupervision(s, lane);
  void queueSnapshotPush();
  return 'retry';
}

/**
 * The task as the TRACKER renders it — the context a question about it has to carry.
 *
 * MEASURED 2026-09-17, and the reason this exists: the supervisor parked `Retry
 * task:9k83sgv4adfljkyezuta as-is, or does it need to be broken down?` and the user answered "why
 * no context? I have no idea what that task is. fix harness to always provide context." A short id
 * is not a task. `{"page":"work","task":<id>}` renders and changes nothing (`renderWorkPage`), so
 * it is safe to call on a task a worker is holding.
 */
async function readTaskView(
  s: FolderSession,
  taskId: string,
): Promise<{ taskView?: string; taskViewWhy?: string }> {
  try {
    const out = await runGuide(['step', JSON.stringify({ page: 'work', task: taskId })], {
      root: s.root,
      timeoutMs: 30_000,
    });
    // SAID, NOT SWALLOWED. Every exit judge from 2026-09-21 to 2026-09-26 (148 of them) was handed
    // "(could not be read)" with no line here, so the empty answer was never told apart from a
    // failed one. The same read outside the host returns the page. The cause goes to the judge
    // too, in the page's place, so its ruling names it instead of "there was no task text".
    if (out.trim()) return { taskView: out.trim() };
    const taskViewWhy = `the tracker's work page for ${taskId} in ${s.root} came back empty`;
    log(`supervisor read an empty work page for ${taskId}`);
    return { taskViewWhy };
  } catch (err) {
    const taskViewWhy = `the tracker's work page for ${taskId} in ${s.root} failed: ${err instanceof Error ? err.message : String(err)}`;
    log(`supervisor could not read ${taskId}: ${err instanceof Error ? err.message : String(err)}`);
    return { taskViewWhy };
  }
}

/**
 * Is this task still held by the run that just ended?
 *
 * `in_progress` is a HOLD and nothing else (see `releaseStrandedTasks`). Any other state — done,
 * validating, blocked on a question, back in the pool — belongs to somebody else's decision, made
 * after the supervisor started looking, and the supervisor does not get to overwrite it. An
 * unreadable tracker answers "no": doing nothing is the safe half of every one of these calls.
 */
async function stillHeld(
  s: FolderSession,
  taskId: string,
  held: 'in_progress' | 'validating' = 'in_progress',
): Promise<boolean> {
  try {
    const db = await connectToRoot(s);
    const task = await findTaskByShortId(db, taskId);
    return task?.state === held;
  } catch (err) {
    log(
      `supervisor could not read the state of ${taskId}: ${err instanceof Error ? err.message : String(err)}`,
    );
    return false;
  }
}

/** The task's first line, as a person would name it — pulled out of the tracker's work page. */
function taskHeadline(view: string | undefined): string | undefined {
  const line = view?.split('\n').find(l => l.startsWith('Work: '));
  if (!line) return undefined;
  const quoted = /"([^"]+)"/.exec(line);
  return (quoted?.[1] ?? line.slice('Work: '.length)).trim() || undefined;
}

/**
 * What a task is frozen with when the ruling named no question of its own.
 *
 * IT SAYS WHAT THE TASK IS. A question that names only a short id is unanswerable — the user is
 * asked to decide the fate of something they cannot see (their own words, 2026-09-17: "why no
 * context? I have no idea what that task is. fix harness to always provide context"). So the
 * headline the tracker shows for the task is quoted into the question itself.
 */
function defaultFreeze(
  reason: string,
  taskView?: string,
): { ask: string; summary: string; verify: string } {
  const title = taskHeadline(taskView);
  const names = title ? `the task "${title}"` : 'this task';
  return {
    ask: `The worker on ${names} was stopped by the supervisor: ${reason}.\n\nThe supervisor could not settle this on its own, which is why it is with you. Nothing will pick the task up until you answer — the next worker would most likely go the same way. Should it be tried again as it stands, or does something about it need to change first?`,
    summary: title
      ? `retry "${clampLine(title, 60)}", or change it first?`
      : 'retry the task, or change it first?',
    verify: 'the user has said whether this task is retried as-is or reworked',
  };
}

/** One line, at most `max` characters — for a question summary, which is read in a list. */
function clampLine(text: string, max: number): string {
  const one = text.replace(/\s+/g, ' ').trim();
  return one.length <= max ? one : `${one.slice(0, max - 1)}…`;
}

/**
 * A SUPERVISED RUN HAS ENDED — and only now may the task be touched (see `HarnessContext.onStopped`).
 *
 * `release` frees the task from its holder, still in progress, so a lane resumes it within seconds.
 * That is right only for a silence a judge could name as a one-off, and it is the judge's call
 * alone: every other stop FREEZES the task with a parked question instead, which takes it out of
 * the pool until the user answers. A task whose worker went silent is a task the next worker walks
 * into the same way, and a lane quietly retrying it forever is the failure mode that hides.
 */
async function onSupervisorStop(
  s: FolderSession,
  stop: {
    lane: WorkerRole;
    taskId?: string;
    reason: string;
    release: boolean;
  },
  /**
   * Which state still means "this run was holding it". `in_progress` for a task worker — the
   * default, and the only case the silence half ever has. The validate lane holds its task in
   * `validating` instead, and asking for `in_progress` there would stand the supervisor down on
   * every ruling it ever made.
   */
  held: 'in_progress' | 'validating' = 'in_progress',
): Promise<void> {
  const freeze = s.pendingFreeze[stop.lane];
  const parts = s.pendingSplit[stop.lane];
  const view = s.supervisedContext[stop.lane];
  /* oxlint-disable typescript/no-dynamic-delete -- closed WorkerRole key; presence is the state */
  delete s.pendingFreeze[stop.lane];
  delete s.pendingSplit[stop.lane];
  /* oxlint-enable typescript/no-dynamic-delete */
  clearSupervision(s, stop.lane);
  // A triage worker holds a MESSAGE, not a task: there is nothing to freeze or release.
  if (!stop.taskId || stop.lane === 'triage') {
    void queueSnapshotPush();
    return;
  }
  // THE TASK MAY HAVE MOVED ON WHILE THE RULING WAS BEING MADE. A judge takes minutes, and in that
  // time the "silent" worker can finish: it marks the task done (or validating, or parks its own
  // question) and only then exits. Every power below writes to the task, and each of them would
  // undo that ending — a split would decompose finished work, a freeze would ask the user what to
  // do about a task that is already done. `in_progress` is the only state that still means "this
  // run is holding it", so it is the only state in which the supervisor is allowed to act.
  if (!(await stillHeld(s, stop.taskId, held))) {
    log(
      `supervisor stands down on ${shortTaskId(stop.taskId)} — it changed state while the run was being judged`,
    );
    void queueSnapshotPush();
    return;
  }
  // THE JUDGE DECIDED, so nobody is asked anything: the task is decomposed and its parts go back
  // into the pool behind it. This is the answer to "it just threw a question for the user to decide
  // to split that long task or retry — should have decided itself" (the user, 2026-09-17).
  if (parts?.length) {
    if (await applySplit(s, stop.taskId, parts, stop.reason)) {
      void queueSnapshotPush();
      return;
    }
    // The split was refused. Falling through FREEZES the task, which is right: the judge has just
    // said this task is too big to finish in one run, so handing it back unchanged would spend
    // another worker proving that again.
  }
  if (stop.release) {
    // A task the VALIDATE lane holds is already back where the next validator takes it from: the
    // row stays `validating` and the lane's own backlog query finds it. There is nothing to
    // release, and `releaseStrandedTasks` would refuse it anyway — it releases holds, and a
    // validating row is not one.
    if (held !== 'in_progress') {
      log(
        `supervisor hands ${shortTaskId(stop.taskId)} straight back to the validate lane — ${stop.reason}`,
      );
      void queueSnapshotPush();
      return;
    }
    try {
      const db = await connectToRoot(s);
      const gone = await releaseStrandedTasks(db, [stop.taskId], parkRepeatedRelease(s));
      for (const released of gone) {
        const line = `released ${released.id} — the supervisor judged the silence a one-off; it stays in progress, first in line, and the next worker continues it`;
        log(line);
        s.activity.record({ kind: 'system', text: line, taskId: released.id });
      }
    } catch (err) {
      log(
        `supervisor could not release ${stop.taskId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    void queueSnapshotPush();
    return;
  }
  const question = freeze ?? defaultFreeze(stop.reason, view);
  try {
    const out = await runGuide(
      [
        'step',
        JSON.stringify({
          page: 'question',
          task: stop.taskId,
          ask: question.ask,
          summary: question.summary ?? 'retry the task, or change it first?',
          verify: question.verify ?? 'the user has said what happens to this task',
          // The lane speaking for the worker it just stopped. The tracker refuses a park on an
          // in-progress task from any caller that is not the holder's lane (it evicts the holder),
          // and this IS that lane — with its worker already gone.
          role: stop.lane,
          // The judge has already read the task, its context and its log, and ruled that only the
          // user can unblock it. Without this, a task carrying topic-index context gets the
          // index's "NOT parked … Nothing was written." at exit 0 and never leaves the pool —
          // measured 2026-09-26 on task aaajausn95c0kcauaa2e: ~30 `stop` rulings in a row, each
          // followed by a fresh validate run a minute later.
          escalate: true,
        }),
      ],
      { root: s.root, timeoutMs: 30_000 },
    );
    // EXIT 0 IS NOT A PARK. The page re-prompts, or lets the topic index answer, at exit 0 and
    // writes nothing — and "out of the pool" was logged over exactly that on task
    // aaajausn95c0kcauaa2e while the lane re-served it. The tracker prints `✓ question <id> parked
    // on` per park; a bare `✓ question` is not enough, because the index's answer prints it too
    // ("ANSWERED FROM THE INDEX … was not parked") and leaves the task in the pool.
    if (!/✓ question \S+ parked on /.test(out)) {
      holdOut(s, stop.taskId, `the tracker wrote nothing — ${clampLine(out, 400)}`);
      void queueSnapshotPush();
      return;
    }
    const line = `parked a question on ${shortTaskId(stop.taskId)} — it is out of the pool until you answer, so nothing retries the run that was stopped`;
    log(line);
    s.activity.record({ kind: 'system', text: line, taskId: shortTaskId(stop.taskId) });
  } catch (err) {
    // THE TRACKER'S OWN WORDS, not just the exit code. `guide-cli exited 1` was the whole of this
    // line for ten consecutive refused parks on 2026-09-21, and the refusal it hid ("role":
    // "validate" is not valid) named its own fix. A `GuideError` carries the page's output; that is
    // the half worth reading.
    const detail =
      err instanceof GuideError && err.output
        ? `${err.message} — ${err.output.replace(/\s+/g, ' ').slice(0, 400)}`
        : err instanceof Error
          ? err.message
          : String(err);
    holdOut(s, stop.taskId, detail);
  }
  void queueSnapshotPush();
}

/**
 * THE STOP STANDS EVEN WHEN THE PARK DOES NOT. A `stop` whose question the tracker refused leaves
 * the task where it was — `in_progress` or `validating` — and both lanes would serve it again
 * seconds later into the same ruling. MEASURED 2026-09-26 on task:aaajausn95c0kcauaa2e: ~100
 * rulings over two hours, every one on the Claude stand-in while opencode was capped. So the host
 * holds it out of every lane for the session and says so; a reload puts it back.
 */
function holdOut(s: FolderSession, taskId: string, why: string): void {
  s.heldOut.add(shortTaskId(taskId) ?? taskId);
  const line = `supervisor could not park a question on ${taskId}: ${why} — held out of every lane until the window reloads, so the stopped run is not retried`;
  log(line);
  s.activity.record({ kind: 'system', text: line, taskId: shortTaskId(taskId) });
}

/**
 * A HOLDER GONE TWICE IN A ROW GOES TO THE USER (see `releaseStrandedTasks`). The same park
 * `onSupervisorStop` sends: in the task lane's name, because the tracker lets only the holder's
 * lane park on an `in_progress` task, and escalated past the topic index. A refused park holds the
 * task out, so the loop does not go round again either way.
 */
function parkRepeatedRelease(s: FolderSession): ParkRepeat {
  return async (taskId, question) => {
    try {
      const ask = { ...question, role: 'task', escalate: true };
      const out = await runGuide(
        ['step', JSON.stringify({ page: 'question', task: taskId, ...ask })],
        { root: s.root, timeoutMs: 30_000 },
      );
      if (!/✓ question \S+ parked on /.test(out)) {
        holdOut(s, taskId, `the tracker wrote nothing — ${clampLine(out, 400)}`);
        return;
      }
      const line = `parked a question on ${taskId} — its worker was gone again with nothing done since the last release, so it is with you instead of served first again`;
      log(line);
      s.activity.record({ kind: 'system', text: line, taskId });
    } catch (err) {
      holdOut(
        s,
        taskId,
        err instanceof GuideError && err.output
          ? `${err.message} — ${err.output.replace(/\s+/g, ' ').slice(0, 400)}`
          : err instanceof Error
            ? err.message
            : String(err),
      );
    }
  };
}

/**
 * Decompose a task into the parts the judge wrote, through the tracker's own `split` page.
 *
 * `researchGate:"no"` is sent with the parts because the gate is a question for an AGENT deciding
 * whether to research first — the judge has already read the task and answered it by writing
 * parts. Returns false if the tracker refused, and the caller then freezes the task instead of
 * pretending the decomposition happened.
 *
 * The split hands the PARENT back to the pool itself (`handBackToPool` at the end of `runSplit`),
 * so there is nothing to release afterwards: work resumes on the first part.
 */
async function applySplit(
  s: FolderSession,
  taskId: string,
  parts: SplitPart[],
  reason: string,
): Promise<boolean> {
  try {
    const out = await runGuide(
      [
        'step',
        JSON.stringify({
          page: 'split',
          task: taskId,
          researchGate: 'no',
          parts: parts.map(p => ({
            title: p.title,
            verify: p.verify,
            summary: p.summary ?? p.title,
            ...(p.notes?.length ? { notes: p.notes } : {}),
          })),
        }),
      ],
      { root: s.root, timeoutMs: 60_000 },
    );
    // The tracker prints a ✓ line per successful split and re-prompts instead when it wants more
    // (an unassigned note handle, a part without a verify). A re-prompt is a refusal.
    if (!out.includes('✓ split')) {
      log(`supervisor: the tracker did not take the split of ${taskId} — ${clampLine(out, 200)}`);
      return false;
    }
    const line = `split ${shortTaskId(taskId)} into ${parts.length} subtask(s) — ${reason}. The parts are in the pool; nothing is waiting on you.`;
    log(line);
    s.activity.record({ kind: 'system', text: line, taskId: shortTaskId(taskId) });
    return true;
  } catch (err) {
    log(
      `supervisor could not split ${taskId}: ${err instanceof Error ? err.message : String(err)}`,
    );
    return false;
  }
}

/**
 * HOW A TAKEN-OVER WORKER THAT ENDED ON ITS OWN IS READ — by its lane's reader, the one its own
 * runs go through, against the lane's binding NOW, the nearest thing to the account it was started
 * on. A run this host stopped or found dead never gets here (`adopted-workers.ts`).
 */
async function readAdoptedRun(
  context: vscode.ExtensionContext,
  claim: AdoptedClaim,
  result: WorkerResult,
): Promise<unknown> {
  const role = claim.role as WorkerRole;
  const s = openSession(context, claim.root ?? projectRootDir());
  const harness = buildHarnessContext(context, s);
  const assignment = harness?.assignments[role];
  if (!harness || !assignment || !claim.subject) return undefined;
  try {
    if (role === 'task') return await readTaskRun(s, harness, assignment, claim.subject, result);
    if (role === 'validate')
      return await readValidateRun(s, harness, assignment, claim.subject, result);
    return readTriageRun(s, assignment, claim.subject, result);
  } catch (err) {
    log(`${role}: the worker taken over from a previous window failed: ${String(err)}`);
    return undefined;
  }
}

/**
 * The triage supervisor: one worker per unprocessed message, one at a time, spawned because a
 * message is waiting rather than because a button was pressed. The backlog comes from a SELECT and
 * new arrivals from a LIVE SELECT — see `triage-supervisor.ts`. Started at activation unless the
 * user's start/pause switch is off, and toggled by it thereafter (see `applyPaused`).
 */
/*
 * Why each lane is NOT WORKING (`FolderSession.laneReasons`), in the supervisor's own words — the
 * same string its `onState` logged. Kept so the board can say what is actually going on instead of
 * guessing; replaced on every transition and dropped the moment a worker starts. Widened past
 * `held` on 2026-09-21: a lane painting "watching for work" over four open tasks has a reason, and
 * it has to give it.
 */

function startTriageSupervisor(context: vscode.ExtensionContext, s: FolderSession): void {
  s.triageSupervisor = createTriageSupervisor({
    adopted: () => adoptedWorkers?.take('triage', s.root),
    connect: () => connectToRoot(s),
    spawn: async message => {
      const harness = buildHarnessContext(context, s);
      const triage = harness?.assignments.triage;
      if (!harness || !triage) {
        log(
          'triage: a message is waiting but no triage profile is configured — set one in the Profiles tab',
        );
        return TriageSpawn.skipped;
      }
      // OUT OF BUDGET, SWITCHED OFF AND SIGNED OUT ARE ONE KIND OF FACT, and they are answered in
      // one place: the account either works right now or it does not, and a run into one that does
      // not costs seconds and produces the CLI's refusal sentence. This is also where a configured
      // stand-in takes over — see the SESSION CAPS block.
      const picked = await runnableFor(s, 'triage', triage);
      if (!picked) return TriageSpawn.skipped;
      const runnable = picked.assignment;
      // AND A FILE THE TRIAGE MODEL CANNOT SEE IS LOOKED AT FIRST — the task lane's twin, one lane
      // earlier, because a pasted screenshot is faced HERE before any task exists to carry it.
      await describedForTriage(s, harness, runnable, message);
      // ONE worker, ONE message, awaited to completion: the supervisor spawns the next only after
      // this promise settles, which is what makes "one triage worker at a time" true.
      s.runTraces.triage = picked.trace;
      const triaged = await runWorker(harness, runnable, {
        role: 'triage',
        messageId: String(message.id),
        messageText: message.text,
      });
      return readTriageRun(s, runnable, String(message.id), triaged);
    },
    spawnFinding: message => spawnTriageFinding(context, s, message),
    // The message left the queue, so its last triage step landed — SIGTERM the worker's group
    // before it spends a closing summary turn. Silent, same ruling as the task lane's `stopWorker`.
    stopWorker: message => {
      void stopWorkersFor(String(message.id), 'triage');
    },
    // The lane's own `skipped` wording is a guess about configuration; when the host knows the
    // real reason (an account out of budget until a stated time) it answers instead.
    skipReason: () => s.limitSkip.triage,
    onState: (state, detail) => {
      // A CAP OUTRANKS THE LANE'S OWN DETAIL on the row. The lane says "held, looking again in 5m",
      // which is true and useless; the cap says which account, until when, and whether a stand-in
      // is running. Both are logged; the row carries the one a person can act on.
      s.laneReasons.triage = state === 'working' ? undefined : (s.limitSkip.triage ?? detail);
      log(`triage supervisor [${s.root}]: ${state} — ${detail}`);
      // `idle` is the lane saying "nothing to do", which is the one transition nobody watches a
      // feed for; every other one is a real event in the run.
      if (state !== 'idle') s.activity.record({ kind: 'lane', lane: 'triage', text: detail, phase: lanePhase(state) });
      void queueSnapshotPush();
    },
  });
  // Not started when the user's switch is off: the object must exist either way so resuming is a
  // `start()` and not a re-activation.
  if (!s.paused) s.triageSupervisor.start();
}

/**
 * ONE triage worker pinned to an approved finding, beside the head worker (msg i0oeepcyyew4ej7pw2ku).
 * Everything lane-keyed belongs to the head run, so this one paints its own row and is judged on its
 * own (`findingContext`); its stop is keyed by its own message id, so neither run stops the other.
 */
async function spawnTriageFinding(
  context: vscode.ExtensionContext,
  s: FolderSession,
  message: MessageRecord,
): Promise<TriageSpawn> {
  const harness = buildHarnessContext(context, s);
  const triage = harness?.assignments.triage;
  if (!harness || !triage) return TriageSpawn.skipped;
  const picked = await runnableFor(s, 'triage', triage);
  if (!picked) return TriageSpawn.skipped;
  const runnable = picked.assignment;
  await describedForTriage(s, harness, runnable, message);
  const trackerCli: JudgeTracker = { guideCliBin: harness.guideCliBin, nodeBin: harness.nodeBin };
  const judge = judgeFor(s, harness.assignments, trackerCli, { lane: 'triage', taskId: undefined });
  const own = findingContext(harness, {
    onUpdate: upd => {
      applyWorkerUpdate({ ...upd, root: s.root });
      if (upd.state !== 'working') s.activity.record({ kind: 'worker', lane: upd.lane, text: upd.message });
      void queueSnapshotPush();
    },
    onSilence: async report => {
      if (s.closed) return { action: 'wait', reason: 'the host is shutting down' };
      const verdict = await superviseSilence(
        { ...report, descendants: await descendantsOf(report.pid) },
        { judge },
      ).catch((err: unknown) => ({
        action: 'wait' as const,
        reason: `the supervisor itself failed (${err instanceof Error ? err.message : String(err)}) — leaving the worker running`,
        recheckMs: undefined,
      }));
      log(`supervisor [triage finding]: ${verdict.action} — ${verdict.reason}`);
      return verdict.action === 'wait'
        ? { action: 'wait', reason: verdict.reason, recheckMs: verdict.recheckMs }
        : { action: 'stop', reason: verdict.reason, release: verdict.action === 'release' };
    },
  });
  const triaged = await runWorker(own, runnable, {
    role: 'triage',
    messageId: String(message.id),
    messageText: message.text,
  });
  return readTriageRun(s, runnable, String(message.id), triaged);
}

/**
 * How a lane's state change reads in the feed, so a lane looking again on a timer collapses into one
 * line (`ActivityFeed.record`). `stopped` is the user's own act, never folded into an earlier one.
 */
function lanePhase(state: string): FeedPhase | undefined {
  if (state === 'working') return 'start';
  return state === 'stopped' ? undefined : 'wait';
}

/** What the triage lane reads from a run that ended — its own, or one it took over. */
function readTriageRun(
  s: FolderSession,
  runnable: WorkerAssignment,
  messageId: string,
  triaged: WorkerResult,
): TriageSpawn {
  if (s.closed) return TriageSpawn.skipped;
  // BEFORE THE REFUSAL READ AND BEFORE ANY RULING. A capped account returns the same empty
  // footprint as a lazy run, and everything downstream of here would then be a statement about
  // the MESSAGE. Nothing is counted and nobody is asked: the account is held until its reset
  // and the lane is woken then.
  const capped = reportSessionLimit(s, {
    lane: 'triage',
    assignment: runnable,
    text: triaged.stdoutTail,
    code: triaged.code,
    limit: triaged.limit,
    ended: triaged.ended,
    subject: messageId,
  });
  if (capped) return capped === 'rerouted' ? TriageSpawn.rerouted : TriageSpawn.skipped;
  // AND AN EXPIRED TOKEN, read in the same breath and for the same reason: the run died on the
  // account, not on the message, and the lane looks again for a configured stand-in.
  if (
    reportSignedOut(s, {
      lane: 'triage',
      assignment: runnable,
      text: triaged.stdoutTail,
      subject: messageId,
    })
  ) {
    return TriageSpawn.skipped;
  }
  // Offline: the message stays unprocessed and the lane's own wait re-serves it — `network-down.ts`.
  if (reportNetwork(s, 'triage', triaged)) return TriageSpawn.worked;
  // This lane has no judge to protect from the event — it re-serves an unprocessed message by
  // itself — so reporting IS the whole fix here: without it a refused triage run is invisible,
  // and the board only shows the same message coming back unprocessed again and again.
  //
  // The streak is counted and said out loud all the same, and the `judge` flag is deliberately
  // ignored: a triage run holds a MESSAGE, and there is no task to freeze, no note to leave and
  // no question to park on it. The user's notification is what this lane has, and it fires on
  // the first refusal.
  //
  // A server crash is reported the same way and for the same reason; the lane's own wait on an
  // unprocessed message is what keeps it from hot-retrying a dead server.
  if (
    reportServerError(s, {
      lane: 'triage',
      assignment: runnable,
      result: triaged,
      subject: messageId,
    })
  ) {
    return TriageSpawn.worked;
  }
  reportModelRefusal(s, {
    lane: 'triage',
    assignment: runnable,
    result: triaged,
    subject: messageId,
  });
  return TriageSpawn.worked;
}

/**
 * The task supervisor: one worker per servable task, one at a time, spawned because work is ready
 * rather than because a button was pressed. "Servable" is resume-first (`activeTask`, so an
 * interrupted `in_progress` task is picked back up with its accumulated `work_log`) then the
 * tracker's own `nextLeaf` walk — see `task-supervisor.ts`. Started at activation unless the user's
 * start/pause switch is off, and toggled by it — together with its triage twin — thereafter (see
 * `applyPaused`).
 */
function startTaskSupervisor(context: vscode.ExtensionContext, s: FolderSession): void {
  s.taskSupervisor = createTaskSupervisor({
    adopted: () => adoptedWorkers?.take('task', s.root),
    heldOut: id => s.heldOut.has(shortTaskId(id) ?? id),
    connect: () => connectToRoot(s),
    // The half of the isolation story that lives out here: while a check that cannot run in a copy
    // holds the real tree, this lane starts nobody new into it (tracker/exclusive.ts).
    exclusiveHold: () => exclusiveHold(s.root),
    // THE MACHINE, NOT THIS WINDOW. A second editor window on the same folder correctly leaves this
    // one's workers alone at activation — and then serves the very task one of them is running,
    // because `in_progress` is a display of a hold and not a lock. The registry is the only store
    // that knows a process is on it, so the dispatch path is given it.
    liveWorkers: () => aliveClaims(),
    projectDir: s.root,
    lanes: () => vscode.workspace.getConfiguration('progressHarness').get<number>('taskLanes', 4),
    loadHold: () => loadHold(readLoad(), aliveClaims(), s.root),
    // task -> validate -> weave: the validate lane picks the `validating` row up as usual, but runs
    // its validator in the lane's space; the verdict is the row leaving `validating`.
    awaitVerdict: async task => {
      const id = shortTaskId(String(task.id)) ?? String(task.id);
      for (;;) {
        const row = await findTaskByShortId(await connectGuide(s.root), id);
        if (row?.state !== 'validating') return row?.state === 'done';
        await new Promise(r => setTimeout(r, 3000));
      }
    },
    // Registered before the worker starts: the validate lane may pick the completed row up while
    // the worker is still exiting, and must run in the space, not the real tree.
    laneSpace: (taskId, cwd) => {
      const id = shortTaskId(taskId) ?? taskId;
      if (cwd) s.laneSpaces.set(id, cwd);
      else s.laneSpaces.delete(id);
    },
    // On a landing conflict: the weaver resolves in the space (task role, may edit), then ONE review
    // judges every involved task's ACs there (validate role, read-only). Same profile as the lane.
    weave: makeWeaver(laneAgent(context, s, 'task')),
    reviewResolution: makeResolutionReviewer(laneAgent(context, s, 'validate')),
    spawn: async (task, cwd) => {
      const harness = buildHarnessContext(context, s);
      const assignment = harness?.assignments.task;
      if (!harness || !assignment) {
        log(
          'task: a task is servable but no task profile is configured — set one in the Profiles tab',
        );
        return TaskSpawn.skipped;
      }
      const taskId = String(task.id);
      // See the triage twin: a capped or signed-out account is caught here rather than discovered
      // from a dead run, and a configured stand-in is picked and announced here (SESSION CAPS).
      const picked = await runnableFor(s, 'task', assignment);
      if (!picked) return TaskSpawn.skipped;
      const runnable = picked.assignment;
      // AND A FILE NOBODY HAS LOOKED AT IS LOOKED AT FIRST — by a model that can, or by the person,
      // who is asked. `false` means the task is now held on that question and nothing spawns.
      if (!(await lookedAtAttachments(s, harness, runnable, task))) return TaskSpawn.skipped;
      // ONE worker, ONE task, awaited to completion: the supervisor spawns the next only after
      // this promise settles, which is what makes "one task worker at a time" true.
      const running = s.taskRuns.start({ assignment: runnable, taskId }, picked.trace);
      const worked = await runWorker(harness, runnable, {
        role: 'task',
        taskId,
        resume: task.state === 'in_progress',
        ...(cwd !== undefined && cwd !== s.root && { cwd }),
      }).finally(() => {
        s.taskRuns.end(running);
        // The run is over, finished or killed: research it spawned has nobody left to read it.
        researchRuns.stopParent(taskId);
      });
      return readTaskRun(s, harness, runnable, taskId, worked);
    },
    // The task left `in_progress`, so the process spawned for it has no work left — SIGTERM its
    // group (`stopWorkersFor`) and let the spawn promise settle when it exits.
    //
    // SILENTLY, AND FOR EVERY TASK — user ruling, 2026-09-21: "if the lane has finished the task,
    // the process must be killed instantly and silently, with no logs — that is the natural
    // behaviour for every task". The first cut logged the stop and put it in the feed as an event
    // worth seeing. It is not one: a worker ends this way on EVERY task the lane finishes, so the
    // line said nothing that the completion itself did not already say, once per task, in the log
    // and the feed. What is still visible is the task's own state change, which is the fact; the
    // process ending is just how the lane holds its one slot.
    stopWorker: task => {
      // Scoped to THIS lane's role: a validator may legitimately be running on the same task id,
      // and it answers to the validate lane's own claim, not to this one. After the tool command
      // in flight: it may be a chain of extends, and only the first has landed.
      void stopWorkersAfterCommand(String(task.id), 'task');
      researchRuns.stopParent(String(task.id));
    },
    // The lane's own `skipped` wording is a guess about configuration; when the host knows the
    // real reason (an account out of budget until a stated time) it answers instead.
    skipReason: () => s.limitSkip.task,
    onState: (state, detail) => {
      // A CAP OUTRANKS THE LANE'S OWN DETAIL on the row. The lane says "held, looking again in 5m",
      // which is true and useless; the cap says which account, until when, and whether a stand-in
      // is running. Both are logged; the row carries the one a person can act on.
      s.laneReasons.task = state === 'working' ? undefined : (s.limitSkip.task ?? detail);
      log(`task supervisor [${s.root}]: ${state} — ${detail}`);
      // `idle` is the lane saying "nothing to do", which is the one transition nobody watches a
      // feed for; every other one is a real event in the run.
      if (state !== 'idle') s.activity.record({ kind: 'lane', lane: 'task', text: detail, phase: lanePhase(state) });
      // Nothing to serve may mean everything left is deferred: arm the wake for the soonest.
      if (state === 'idle') void tendDeferred(s);
      void queueSnapshotPush();
    },
  });
  // See the triage twin: created always, started only when the user's switch is on.
  if (!s.paused) s.taskSupervisor.start();
}

/** One agent run with a caller-written brief, through the task lane's worker machinery and profile. */
function laneAgent(context: vscode.ExtensionContext, s: FolderSession, role: 'task' | 'validate'): AgentRun {
  return async (brief, cwd) => {
    const harness = buildHarnessContext(context, s);
    const assignment = harness?.assignments.task;
    if (!harness || !assignment) throw new Error('weave: no task profile is configured');
    return (await runWorker(harness, assignment, { role, brief, cwd })).stdoutTail;
  };
}

/** What the task lane reads from a run that ended — its own, or one it took over. */
async function readTaskRun(
  s: FolderSession,
  harness: HarnessContext,
  runnable: WorkerAssignment,
  taskId: string,
  worked: WorkerResult,
): Promise<TaskSpawn> {
  if (s.closed) return TaskSpawn.skipped;
  // STOPPED FOR A BETTER STEP (`preemptStandIns`): nothing to read about the task — straight round,
  // and the resume continues its session on the returning pair.
  const outranked = s.preempted.delete(taskId);
  // THE CAP IS READ FIRST — before the footprint is even interpreted. This is the line whose
  // absence cost six tasks four fruitless attempts and a parked question each on 2026-09-21:
  // the account was out of budget and every read below this point would have been a diagnosis
  // of the task. `skipped`, so the lane holds instead of going round — the reset wakes it.
  const capped = reportSessionLimit(s, {
    lane: 'task',
    assignment: runnable,
    text: worked.stdoutTail,
    code: worked.code,
    limit: worked.limit,
    ended: worked.ended,
    subject: taskId,
    taskId,
  });
  if (capped) return capped === 'rerouted' ? TaskSpawn.rerouted : TaskSpawn.skipped;
  // AND THE EXPIRED-TOKEN TWIN, read here for the same reason the cap is: below this line every
  // reading of an empty run becomes a diagnosis of the TASK, and this run never got a turn.
  // `skipped` hands the task straight back, and the look-again picks the fallback account.
  if (
    reportSignedOut(s, {
      lane: 'task',
      assignment: runnable,
      text: worked.stdoutTail,
      subject: taskId,
      taskId,
    })
  ) {
    return TaskSpawn.skipped;
  }
  const offline = reportNetwork(s, 'task', worked, taskId);
  // ONLY A FINISHED UNIT OF WORK IS HANDED OVER. This used to enqueue on EVERY return, on the
  // strength of the worker having called `start` — so a worker that resumed, logged a next
  // step and quit sent its still-in-progress task to a validator, which then had to notice the
  // row was not `validating` and drop it. Measured on task:tmmhvmhc5ply524j9wp2: 30 handovers,
  // 30 drops, and for one window a validator and a task worker painted on the same task.
  // The worker's own step calls say whether it ended anything; nothing else has to guess.
  if (worked.footprint !== 'ended') {
    if (outranked) return TaskSpawn.rerouted;
    const outcome = spawnFor(worked.footprint);
    // `changed`: it did real work and stopped mid-task. Nothing to judge — the next dispatch
    // continues from where it got to, which is the ordinary shape of a long task.
    if (outcome === TaskSpawn.worked) {
      clearExitStreak(s, 'task', taskId);
      return outcome;
    }
    // REFUSED, NOT IDLE. A provider that rejected the brief produces the same empty footprint
    // as a lazy run, and everything below this line would then be a ruling about the task.
    //
    // `stalled`, so the lane goes round AT ONCE — see `NO_WAITING` in `model-refusal.ts` for
    // why there is nothing here to wait for. Once the same subject has been refused
    // `REFUSALS_BEFORE_THE_JUDGE` times running, retrying has stopped working and the run does
    // go to the judge — told the truth about it (`refused`), so it rules on the refusals and
    // not on the task.
    if (stoppedByUser(s, 'task', taskId)) return TaskSpawn.skipped;
    // OFFLINE, NOT IDLE: the model API could not be reached. Retried after a short wait for as long
    // as the outage lasts; never an attempt, never judged — `network-down.ts`.
    if (offline) return TaskSpawn.crashed;
    // CRASHED, NOT IDLE: opencode's server failed the run before it got a turn. A lone crash is
    // retried after a short wait; a streak pauses the subject. Neither is an attempt and neither
    // reaches the judge — see
    // `server-error.ts`.
    const crashed = reportServerError(s, {
      lane: 'task',
      assignment: runnable,
      result: worked,
      subject: taskId,
      taskId,
    });
    if (crashed) return crashed.pause ? TaskSpawn.serverDown : TaskSpawn.crashed;
    // KILLED BY THE API, NOT IDLE: a 529 is retried after a pause; once the tries are used up the
    // judge rules on it as an infrastructure failure, with the run's work log — `api-overload.ts`.
    const overloaded = reportOverload(s, { lane: 'task', result: worked, subject: taskId, taskId });
    if (overloaded?.retry) return TaskSpawn.crashed;
    const refused = reportModelRefusal(s, {
      lane: 'task',
      assignment: runnable,
      result: worked,
      subject: taskId,
      taskId,
    });
    if (refused && !refused.judge) return TaskSpawn.stalled;
    // `stalled`: the session left NO footprint on the tracker. This is the event the attempt
    // cap and then the backoff stood in for; it goes to the judge now, which decides what the
    // next run gets instead of deciding how long to wait for it (see `ruleOnStalledExit`).
    const ruled = await ruleOnStalledExit(s, {
      lane: 'task',
      subject: taskId,
      taskId: worked.workedTaskId ?? taskId,
      result: worked,
      backend: runnable.profile.backend,
      configDir: runnable.profile.configDir,
      judge: judgeFor(s, harness.assignments, harness, {
        lane: 'task',
        taskId: worked.workedTaskId ?? taskId,
      }),
      judgeAssignment: judgeAssignment(harness.assignments),
      held: 'in_progress',
      refused: refused?.facts,
      overloaded: overloaded?.retry === false ? overloaded.infrastructure : undefined,
    });
    return ruled === 'retry' ? TaskSpawn.stalled : TaskSpawn.deferred;
  }
  clearExitStreak(s, 'task', taskId);
  // HANDED OFF, NOT AWAITED. The validate pass used to run inside this promise, which meant
  // the next servable task could not start until the previous task's validation had returned —
  // two agents that touch different tasks, serialized for no reason. It is now its own lane
  // (`validate-supervisor.ts`): this returns immediately and the task lane takes the next task
  // while the validate lane checks the one just finished.
  const finished = worked.workedTaskId ?? taskId;
  s.activity.record({
    kind: 'lane',
    lane: 'validate',
    taskId: shortTaskId(finished),
    text: 'handed over to the validate lane — the task lane goes straight on to the next task',
  });
  s.validateSupervisor?.enqueue(finished);
  return TaskSpawn.worked;
}

/**
 * The validate supervisor: one worker per finished task, one at a time. Its backlog is a SELECT on
 * the tracker — the tasks sitting in `validating`, the state a task lands in when its own worker
 * calls it finished and leaves until a validator has re-checked it. The task lane's handoff is a
 * wake, not the source of work, so a pending validation survives a reload (see
 * `validate-supervisor.ts`).
 */
function startValidateSupervisor(context: vscode.ExtensionContext, s: FolderSession): void {
  s.validateSupervisor = createValidateSupervisor({
    adopted: () => adoptedWorkers?.take('validate', s.root),
    heldOut: id => s.heldOut.has(shortTaskId(id) ?? id),
    // The same window the task lane respects: no validator is started into an unisolated check.
    exclusiveHold: () => exclusiveHold(s.root),
    // A spawn-env fix is proven only by a worker this window spawns, so not from a stale bundle.
    staleWindow: async taskId => {
      const db = await connectGuide(s.root);
      const bundle = join(context.extensionUri.fsPath, 'dist', 'extension.cjs');
      return staleSpawnEnvHold(await findTaskByShortId(db, taskId), bundle);
    },
    spawn: async (taskId, started) => {
      const harness = buildHarnessContext(context, s);
      const validate = harness?.assignments.validate;
      if (!harness || !validate) {
        log(
          'validate: a finished task is waiting but no validate profile is configured — set one in the Profiles tab',
        );
        return ValidateSpawn.skipped;
      }
      // See the triage twin (SESSION CAPS). This lane matters most of the three: its profile is
      // also the JUDGE's, so a cap or an expired token here would otherwise be discovered once per
      // run, per lane.
      const picked = await runnableFor(s, 'validate', validate);
      if (!picked) return ValidateSpawn.skipped;
      const runnable = picked.assignment;
      // #2: A VERDICT ABOUT NOTHING IS NOT A VALIDATION. A task whose own worker reported it
      // finished with no progress logged and no check filed carries nothing for a validator to
      // READ — the completion is the only evidence, and a validator over it files nothing back
      // (MEASURED 2026-09-23: a validate session that used 0 tokens in 1 turn and added exactly
      // that). The row is sitting in `validating` with empty hands, so the answer is to land it
      // done and drop the id — one DB write instead of a model run.
      if (await taskCarriesNoEvidenceToRecheck(s, taskId)) {
        const label = shortTaskId(taskId) ?? taskId;
        log(
          `validate: ${label} — no work done and no checks claimed, landed done without a validator`,
        );
        s.activity.record({
          kind: 'lane',
          lane: 'validate',
          taskId: label,
          text: 'nothing to re-check — no work logged, no checks claimed: landed done without a validator',
        });
        return ValidateSpawn.unneeded;
      }
      // ONE worker, ONE task, awaited to completion: this lane spawns the next only after this
      // promise settles. It does NOT hold up the task lane, which is the point of the split.
      const space = s.laneSpaces.get(shortTaskId(taskId) ?? taskId);
      s.runTraces.validate = picked.trace;
      started?.();
      const ran = await runWorker(harness, runnable, { role: 'validate', taskId, ...(space !== undefined && { cwd: space }) });
      return readValidateRun(s, harness, runnable, taskId, ran);
    },
    // The lane's own `skipped` wording is a guess about configuration; when the host knows the
    // real reason (an account out of budget until a stated time) it answers instead.
    skipReason: () => s.limitSkip.validate,
    onState: (state, detail) => {
      // A CAP OUTRANKS THE LANE'S OWN DETAIL on the row. The lane says "held, looking again in 5m",
      // which is true and useless; the cap says which account, until when, and whether a stand-in
      // is running. Both are logged; the row carries the one a person can act on.
      s.laneReasons.validate = state === 'working' ? undefined : (s.limitSkip.validate ?? detail);
      log(`validate supervisor [${s.root}]: ${state} — ${detail}`);
      // `idle` is the lane saying "nothing to do", which is the one transition nobody watches a
      // feed for; every other one is a real event in the run.
      if (state !== 'idle') s.activity.record({ kind: 'lane', lane: 'validate', text: detail, phase: lanePhase(state) });
      void queueSnapshotPush();
    },
    backlog: async () => {
      const db = await connectGuide(s.root);
      // `String(t.id)` — the SAME spelling the task lane enqueues (`String(task.id)`), so the
      // handoff and the query cannot produce two entries for one task.
      return (await listTasksAwaitingValidation(db)).map(t => String(t.id));
    },
    // What the row says RIGHT NOW — read before a validator is spawned (an id queued while the row
    // was `validating` may have been sent back and re-picked-up since) and again by `enforceClaim`
    // while one runs. `gone` for a deleted row: there is no task left to validate either way, so it
    // drops the id and stops the validator just the same.
    taskState: async taskId => {
      const db = await connectGuide(s.root);
      return (await findTaskByShortId(db, taskId))?.state ?? 'gone';
    },
    verdict: async taskId => describeVerdict(await findTaskByShortId(await connectGuide(s.root), taskId)),
    // The row left `validating`, so the verdict is in and the validator has nothing left to check —
    // SIGTERM its group (`stopWorkersFor`, never a kill). Same shape as the task lane's, and just
    // as silent, for the same ruling: the verdict is the event, not the process ending after it.
    stopWorker: taskId => {
      // Scoped to THIS lane's role — the task worker on the same id is not this lane's to stop.
      // After the tool command in flight: the row turns `done` before the verdict's `guide step`
      // exits, and a stop then killed it (audit 2026-10-25: 59 of 70 verdicts read exit 137).
      void stopWorkersAfterCommand(taskId, 'validate');
    },
  });
  // See the twins: created always, started only when the user's switch is on.
  if (!s.paused) s.validateSupervisor.start();
}

/** What the validate lane reads from a run that ended — its own, or one it took over. */
async function readValidateRun(
  s: FolderSession,
  harness: HarnessContext,
  runnable: WorkerAssignment,
  taskId: string,
  ran: WorkerResult,
): Promise<ValidateSpawn> {
  if (s.closed) return ValidateSpawn.skipped;
  // Before the footprint is read, as in the task lane: a validator that hit a cap checked
  // nothing, and "the validator filed no answer" would be a claim about this task.
  const capped = reportSessionLimit(s, {
    lane: 'validate',
    assignment: runnable,
    text: ran.stdoutTail,
    code: ran.code,
    limit: ran.limit,
    ended: ran.ended,
    subject: taskId,
    taskId,
  });
  if (capped) return capped === 'rerouted' ? ValidateSpawn.rerouted : ValidateSpawn.skipped;
  // AND THE EXPIRED-TOKEN TWIN: a validator whose account is signed out checked nothing, and
  // "the validator filed no answer" would be a claim about this task.
  if (
    reportSignedOut(s, {
      lane: 'validate',
      assignment: runnable,
      text: ran.stdoutTail,
      subject: taskId,
      taskId,
    })
  ) {
    return ValidateSpawn.skipped;
  }
  const offline = reportNetwork(s, 'validate', ran, taskId);
  // THE SAME READING AS THE TASK LANE. A validator that ended the run or moved the task filed
  // an answer; one that only read the file and exited filed nothing, and re-running it on the
  // same evidence is the loop. That exit goes to the judge, which writes the next validator a
  // handoff, splits the task, or freezes it with a question.
  if (ran.footprint !== 'ended' && spawnFor(ran.footprint) !== TaskSpawn.worked) {
    // Same reading as the task lane: a refused request is not a validator that shirked, so it
    // never reaches the judge and never becomes a reject or a question about the task — until
    // the same subject has been refused `REFUSALS_BEFORE_THE_JUDGE` times in a row, which is a
    // fact about the lane and goes to the judge with the refusals named.
    if (stoppedByUser(s, 'validate', taskId)) return ValidateSpawn.skipped;
    // Offline: the task lane's reading — retried after a wait until the network is back, never judged.
    if (offline) return ValidateSpawn.crashed;
    // The task lane's reading of a server crash: retried after a wait, paused on a streak, never judged.
    const crashed = reportServerError(s, {
      lane: 'validate',
      assignment: runnable,
      result: ran,
      subject: taskId,
      taskId,
    });
    if (crashed) return crashed.pause ? ValidateSpawn.serverDown : ValidateSpawn.crashed;
    const overloaded = reportOverload(s, { lane: 'validate', result: ran, subject: taskId, taskId });
    if (overloaded?.retry) return ValidateSpawn.crashed;
    const refused = reportModelRefusal(s, {
      lane: 'validate',
      assignment: runnable,
      result: ran,
      subject: taskId,
      taskId,
    });
    if (refused && !refused.judge) return ValidateSpawn.stalled;
    const ruled = await ruleOnStalledExit(s, {
      lane: 'validate',
      subject: taskId,
      taskId,
      result: ran,
      backend: runnable.profile.backend,
      configDir: runnable.profile.configDir,
      judge: judgeFor(s, harness.assignments, harness, { lane: 'validate', taskId }),
      judgeAssignment: judgeAssignment(harness.assignments),
      held: 'validating',
      refused: refused?.facts,
      overloaded: overloaded?.retry === false ? overloaded.infrastructure : undefined,
    });
    return ruled === 'retry' ? ValidateSpawn.stalled : ValidateSpawn.deferred;
  }
  clearExitStreak(s, 'validate', taskId);
  return ValidateSpawn.worked;
}

async function parkAnswer(
  s: FolderSession,
  taskId: string,
  questionId: string,
  answer: string,
  attachments: CaptureAttachment[],
): Promise<void> {
  // Dropped or merged since the board painted it: the re-read removes the stale card.
  const db = await connectToRoot(s);
  const task = await findTaskByShortId(db, shortTaskId(taskId) ?? taskId);
  if (!task) throw new TaskNotFound(taskId);
  // ASKED BEFORE IT IS ANSWERED, because answering closes the question this has to recognise.
  const held = await isVisionHold(s, questionId);
  const payload = JSON.stringify({
    page: 'answer',
    task: taskId,
    question: questionId,
    answer: answerWords(answer, attachments),
  });
  await runGuide(['step', payload], { root: s.root, timeoutMs: 30_000 });
  // The answer already landed, so a file that fails to store is reported, never a lost answer.
  if (attachments.length > 0) {
    try {
      await attachToAnswer(db, task.id, questionId, attachments);
    } catch (err) {
      void vscode.window.showWarningMessage(
        `Progress: the answer was sent, but ${attachments.length} attached file(s) were not stored — ${String(err)}`,
      );
    }
  }
  if (held) await describeFromAnswer(s, taskId, answer);
}

/**
 * THE NO-EVIDENCE GATE (improvement #2): skip the validator when the completed task carries
 * nothing to re-check. A task that arrived in `validating` with NO progress logged and NO check
 * filed is a completion whose only evidence is the completion itself — spawning an agent to read it
 * is the exact "validate of nothing" the lane exists to avoid (a session that used 0 tokens in 1
 * turn, MEASURED 2026-09-23, `placedance` task `964385bc`). Since there is nothing behind the row,
 * it does not wait: it lands `done` (see `completeTask`'s `landDone`, built for exactly this
 * reading) and the queue drops the id.
 *
 * CONSERVATIVE BY CONSTRUCTION. Only a CONFIRMED reading of BOTH empty returns true; an unreadable
 * row, an absent task or a single logged entry still gets its validator. Skipping on a lie would
 * mark work done that was not; sending an empty row to a validator costs one run.
 */
async function taskCarriesNoEvidenceToRecheck(s: FolderSession, taskId: string): Promise<boolean> {
  try {
    const db = await connectGuide(s.root);
    const task = await findTaskByShortId(db, taskId);
    if (!task) return false;
    if ((task.work_log?.length ?? 0) > 0 || (task.ac_checks?.length ?? 0) > 0) return false;
    await completeTask(db, task.id, { landDone: true });
    return true;
  } catch {
    return false;
  }
}

/** Was this the question a blind harness parked on an attachment nobody could read? */
async function isVisionHold(s: FolderSession, questionId: string): Promise<boolean> {
  try {
    const db = await connectToRoot(s);
    const found = await findQuestionById(db, questionId);
    return found?.question.summary === VISION_HOLD_SUMMARY;
  } catch {
    // Unreadable: treat it as an ordinary answer. Writing a description that was never asked for
    // would be worse than not writing one that was.
    return false;
  }
}

/**
 * The user's own words become the attachment's description — verbatim, to every undescribed image
 * on the task, which is exactly the set the question named. USER RULING, 2026-09-22: the task is
 * "blocked until user describes what is on image", and this is what unblocks it: the next dispatch
 * finds a described file and the lane spawns on its own model.
 */
async function describeFromAnswer(s: FolderSession, taskId: string, answer: string): Promise<void> {
  const words = answer.trim();
  if (words === '') return;
  try {
    const db = await connectToRoot(s);
    const task = await findTaskByShortId(db, shortTaskId(taskId) ?? taskId);
    if (!task) return;
    const rows = await attachmentsForTask(db, task);
    for (const row of rows) {
      if (!row.mime.startsWith('image/')) continue;
      if ((row.description ?? '').trim() !== '') continue;
      await describeAttachment(db, shortId(row.id), words);
      const line = `${row.name} is described in your words now — every worker on this task reads that instead of the file`;
      log(`vision ${line}`);
      s.activity.record({ kind: 'system', text: line, taskId: shortTaskId(taskId) });
    }
  } catch (err) {
    log(
      `vision could not record your description — ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * THE USER ADDS CONTEXT TO A TASK — from the dashboard, at any point in that task's life.
 *
 * Routed through the same `enrich` page an agent would use (as `parkAnswer` is), so the page's
 * duplicate collapse, note handle and refusals hold for the dashboard too.
 *
 * `fromUser` is the whole point of the call. `enrich` notifies a RUNNING worker only when the
 * write demonstrably did not come from the worker itself, and it reads an unlabelled caller as
 * that worker (see `notifyRunningAgent`). The host is neither a lane nor the holder, so without
 * this flag the user's note would land on the row and the agent already executing the task would
 * never hear about it — which is exactly the case the user asked for.
 *
 * Files are stored on the task FIRST, so the note can name them by `att:` handle and the worker it
 * is pushed to knows what to open.
 */
async function addTaskContext(
  taskId: string,
  note: string,
  attachments: CaptureAttachment[],
): Promise<void> {
  let stored: Awaited<ReturnType<typeof attachToTask>> = [];
  if (attachments.length > 0) {
    const db = await connectToRoot(activeSession());
    const task = await findTaskByShortId(db, shortTaskId(taskId) ?? taskId);
    if (!task) throw new TaskNotFound(taskId);
    stored = await attachToTask(db, task.id, attachments);
  }
  const words = contextWords(note, stored);
  const payload = JSON.stringify({ page: 'enrich', task: taskId, note: words, fromUser: true });
  await runGuide(['step', payload], { timeoutMs: 30_000, caller: 'user' });
  activeSession().activity.record({
    kind: 'system',
    text: `you added context to ${shortTaskId(taskId)}: ${words}`,
    taskId: shortTaskId(taskId),
  });
}

/** THE USER REWRITES ONE CONTEXT NOTE — through `correct-note`, so its refusals reach the board. */
async function correctTaskNote(taskId: string, noteId: string, text: string): Promise<void> {
  const payload = JSON.stringify({ page: 'correct-note', task: taskId, note: noteId, text });
  await runGuide(['step', payload], { timeoutMs: 30_000 });
  activeSession().activity.record({
    kind: 'system',
    text: `you edited context ${noteId} on ${shortTaskId(taskId)}: ${text}`,
    taskId: shortTaskId(taskId),
  });
}

/**
 * THE USER REMOVES ONE CONTEXT NOTE — asked first and modally, like `deleteMessage`: `delete-note`
 * removes it for good. Only a confirm sends the page's `"confirm":true`.
 */
async function deleteTaskNote(taskId: string, noteId: string): Promise<void> {
  const text = activeSession()
    .lastSnapshot?.tasks?.find(t => t.id === taskId)
    ?.notes?.find(n => n.id === noteId)?.text;
  const confirmLabel = 'Remove context';
  const picked = await vscode.window.showWarningMessage(
    `Remove “${clampLine(text?.trim() || noteId, 80)}”?`,
    { modal: true, detail: 'The note is removed from the task for good. This cannot be undone.' },
    confirmLabel,
  );
  if (picked !== confirmLabel) return; // dismissed — the note is untouched
  const payload = JSON.stringify({
    page: 'delete-note',
    task: taskId,
    note: noteId,
    confirm: true,
  });
  await runGuide(['step', payload], { timeoutMs: 30_000 });
  activeSession().activity.record({
    kind: 'system',
    text: `you removed context ${noteId} from ${shortTaskId(taskId)}`,
    taskId: shortTaskId(taskId),
  });
}

/**
 * THE USER DECIDES ON A PARKED FINDING, or sets how findings are handled — through the tracker's
 * own `findings` page, so its refusals (not a finding, already decided) reach the board's error
 * banner like any other page's. An approval needs nothing more here: the write lands on `message`,
 * which wakes the triage supervisor's LIVE SELECT, and triage turns it into a task.
 */
async function runFindingsIntent(intent: FindingsIntent): Promise<void> {
  await runGuide(['step', findingsPayload(intent)], { timeoutMs: 30_000, caller: 'user' });
  // An edit takes an approved finding off the triage run reading it; that run read the old words.
  if (intent.type === 'editFinding') {
    for (const worker of await stopWorkersFor(`message:${intent.findingId}`, 'triage')) {
      log(`stopped the triage worker (pid ${worker.pid}) on msg:${intent.findingId} — you changed it`);
    }
  }
  activeSession().activity.record({ kind: 'system', text: findingsActivity(intent) });
}

/**
 * THE USER'S HANDS ON AN UNTRIAGED MESSAGE — through the tracker's `inbox` page, so its refusal
 * (already triaged) reaches the board as an error. A take over, edit or delete also SIGTERMs the
 * triage worker on that message: the page took the message off it, and the worker's run is now
 * against words the user rewrote or removed.
 */
async function runInboxIntent(intent: InboxIntent): Promise<void> {
  await runGuide(['step', inboxPayload(intent)], { timeoutMs: 30_000, caller: 'user' });
  if (intent.type !== 'releaseMessage') {
    for (const worker of await stopWorkersFor(`message:${intent.messageId}`, 'triage')) {
      log(
        `stopped the triage worker (pid ${worker.pid}) on msg:${intent.messageId} — you changed it`,
      );
    }
  }
  activeSession().activity.record({ kind: 'system', text: inboxActivity(intent) });
}

/**
 * THE USER THROWS AN UNTRIAGED MESSAGE AWAY — asked first and modally, like `discardTask`: the
 * `inbox` page's delete is for good, and the board has no way to bring the words back. Only a
 * confirm sends the page's `"confirm":true`; a dismissal leaves the message untouched.
 */
async function deleteMessage(
  intent: Extract<InboxIntent, { type: 'deleteMessage' }>,
): Promise<void> {
  const text = activeSession().lastSnapshot?.inbox?.find(m => m.id === intent.messageId)?.text;
  const confirmLabel = 'Delete message';
  const picked = await vscode.window.showWarningMessage(
    `Delete “${clampLine(text?.trim() || `msg:${intent.messageId}`, 80)}”?`,
    {
      modal: true,
      detail:
        'It is removed from the triage queue for good, and any task linking it loses the link. ' +
        'This cannot be undone.',
    },
    confirmLabel,
  );
  if (picked !== confirmLabel) return; // dismissed — the message is untouched
  await runInboxIntent(intent);
}

/**
 * THE USER MOVES A TASK IN THE QUEUE — by naming the neighbour it should land next to.
 *
 * Routed through the same `prioritize` page an agent would use, so its rules hold for the
 * dashboard too: the rank is the MIDPOINT between the anchor and the mark past it (no renumbering
 * of anything else), and an anchor carrying no mark of its own is given one so the two stay
 * adjacent. That is why the webview sends a neighbour and never a number — the numbers are
 * midpoints, and picking one here would be a second, drifting ordering rule.
 *
 * `why` records who moved it: a rank with no argument next to it reads as an accident, and the
 * agents that print the order have no other way to tell a user's placement from a triage worker's.
 */
/**
 * MOVES RUN ONE AT A TIME, IN THE ORDER THEY WERE SENT. The arrows stay live while a move is in
 * flight, and each click is an anchor computed against the order the previous one painted — so
 * "up" twice is "before B" then "before A". Run side by side, the second could land first and the
 * first would then pull the task back down a place. A refused move does not stop the next one.
 */
let moveQueue: Promise<unknown> = Promise.resolve();

function moveTask(taskId: string, before?: string, after?: string): Promise<void> {
  const run = moveQueue.then(() => placeTask(taskId, before, after));
  moveQueue = run.catch(() => undefined);
  return run;
}

async function placeTask(taskId: string, before?: string, after?: string): Promise<void> {
  const payload = JSON.stringify({
    page: 'prioritize',
    task: taskId,
    ...(before ? { before } : {}),
    ...(after ? { after } : {}),
    why: 'placed here from the dashboard by the user',
  });
  await runGuide(['step', payload], { timeoutMs: 30_000 });
  const where = before ? `above ${before}` : after ? `below ${after}` : 'at the end';
  activeSession().activity.record({
    kind: 'system',
    text: `you moved ${shortTaskId(taskId)} ${where}`,
    taskId: shortTaskId(taskId),
  });
}

/**
 * THE USER THROWS A TASK AWAY — the board's half of the 2026-09-21 ruling on duplicate work
 * (task ldc6lx9zrguiyvkbdo3i): the tracker stops guessing which repeat meant nothing, and the user
 * gets one press to get rid of the work item they do not want.
 *
 * Routed through the same `state` page an agent would use, with `"to":"archive"` — so there is ONE
 * meaning of "off the live board" and the page's own rules hold for the dashboard too. Nothing is
 * deleted: the row, its work log and its questions stay, and `{"page":"state","to":"open"}` brings
 * it back.
 *
 * ASKED FIRST, and modally, unlike every other task control here. Moving a task is undone by the
 * arrow next to it and a note is added to a list the user can read, but the board has no
 * un-archive control at all — so a misclick on this one is a one-way trip as far as the dashboard
 * is concerned, and the confirmation names the task it is about to take away. A dismissal returns
 * having done nothing, which is why this intent has no optimistic version (see `optimisticFor`).
 */
/**
 * THE ONE MODAL "are you sure" GATE the task row's moves share — every button on a task costs a
 * real runner when mis-clicked, and the board itself cannot pay for that. USER RULING 2026-09-24:
 * ALL of them confirm, done/park/reopen/discard alike — the old argument was reversibility (the
 * board can undo each), and the ruling threw it out: an accidental `reopen` hands a finished task
 * to a worker who will do it again, which is a bill the undo cannot refund. Same shape and same
 * dismiss-behavior as the discard dialog that started this: on anything but the confirm label the
 * task is untouched.
 */
async function confirmTaskAction(
  heading: string,
  taskId: string,
  detail: string,
  confirmLabel: string,
): Promise<boolean> {
  const label = taskLabel(taskId);
  const picked = await vscode.window.showWarningMessage(
    `${heading} “${clampLine(label, 80)}”?`,
    { modal: true, detail },
    confirmLabel,
  );
  return picked === confirmLabel;
}

async function discardTask(taskId: string): Promise<void> {
  const confirmed = await confirmTaskAction(
    'Discard',
    taskId,
    'It is archived: off the board, out of every lane, and no worker will be given it. ' +
      'Its unfinished subtasks are discarded with it. ' +
      'Nothing is deleted — its work log and history are kept, and an agent can reopen it with ' +
      `{"page":"state","task":"${shortTaskId(taskId) ?? taskId}","to":"open"}.`,
    'Discard task',
  );
  if (!confirmed) return; // dismissed — the task is untouched

  const payload = JSON.stringify({ page: 'state', task: taskId, to: 'archive' });
  await runGuide(['step', payload], { timeoutMs: 30_000 });
  activeSession().activity.record({
    kind: 'system',
    text: `you discarded ${shortTaskId(taskId) ?? taskId}: ${taskLabel(taskId)}`,
    taskId: shortTaskId(taskId),
  });
}

/** THE USER WAKES A DEFERRED TASK — the deferral is dropped and the lanes look again at once. */
async function wakeTask(taskId: string): Promise<void> {
  const payload = JSON.stringify({ page: 'defer', task: taskId, clear: true, reason: 'woken by the user' });
  await runGuide(['step', payload], { timeoutMs: 30_000, caller: 'user' });
  const s = activeSession();
  retryLanes(s);
  void tendDeferred(s);
  s.activity.record({
    kind: 'system',
    text: `you woke ${shortTaskId(taskId) ?? taskId}: ${taskLabel(taskId)}`,
    taskId: shortTaskId(taskId),
  });
}

/**
 * THE USER HAS SOMETHING MORE URGENT — this task takes over from whatever is running (task
 * iwuoll3s2nzzf5hpoofn). The `interrupt` page does the tracker half: the running task goes back to
 * `open`, its notes untouched, and this one goes `in_progress`. The lane does the rest on its own:
 * `enforceClaim` stops the worker whose task left `in_progress`, and the next spawn serves the
 * `in_progress` task first. `claimed` comes BEFORE the page, so the lane counts this seconds-old
 * claim as its own instead of holding it as another lane's worker coming up.
 *
 * With nothing running, `interrupt` refuses, so `start` claims the task instead.
 */
async function takeOverTask(taskId: string): Promise<void> {
  const s = activeSession();
  const running = s.lastSnapshot?.tasks.find(t => t.stateRaw === 'in_progress' && t.id !== taskId);
  const confirmed = await confirmTaskAction(
    'Work now',
    taskId,
    running
      ? `“${clampLine(taskLabel(running.id), 80)}” is being worked. Its worker is stopped and the ` +
          'task goes back to the open queue with its work log kept, so a later worker resumes it ' +
          'from there. This task is worked next.'
      : 'Nothing is being worked right now. This task is worked next.',
    'Work now',
  );
  if (!confirmed) return;

  s.taskSupervisor?.claimed(taskId);
  const page = running ? 'interrupt' : 'start';
  await runGuide(['step', JSON.stringify({ page, task: taskId })], { timeoutMs: 30_000 });
  s.activity.record({
    kind: 'system',
    text: running
      ? `you put ${shortTaskId(taskId) ?? taskId} ahead of ${shortTaskId(running.id) ?? running.id}, which went back to open`
      : `you started ${shortTaskId(taskId) ?? taskId}`,
    taskId: shortTaskId(taskId),
  });
}

/**
 * MOVE A TASK OR A MESSAGE TO ANOTHER FOLDER, with everything linked to it — the `move-folder`
 * page, run twice: once without `confirm` to read what would move, shown to the user in the
 * modal, and once with it. The folder is picked from this window's other open tabs, or browsed
 * for; the page itself refuses one that holds no tracker.
 */
async function moveToFolder(subject: { task: string } | { message: string }): Promise<void> {
  const here = projectRootDir();
  const browse = 'Another folder…';
  const picked = await vscode.window.showQuickPick(
    [
      ...tabs()
        .views(tabStatus)
        .filter(t => t.root !== here)
        .map(t => ({ label: t.name, description: t.root, root: t.root })),
      { label: browse, description: 'Pick any folder that has a tracker', root: '' },
    ],
    { title: 'Move to which folder?', placeHolder: 'Everything linked to it moves too' },
  );
  if (!picked) return;
  let folder = picked.root;
  if (!folder) {
    const chosen = await vscode.window.showOpenDialog({
      canSelectFolders: true,
      canSelectFiles: false,
      canSelectMany: false,
      openLabel: 'Move here',
    });
    if (!chosen?.[0]) return;
    folder = chosen[0].fsPath;
  }

  const payload = { page: 'move-folder', ...subject, folder };
  const preview = await runGuide(['step', JSON.stringify(payload)], { timeoutMs: 30_000, caller: 'user' });
  const listing = preview
    .split('\n')
    .filter(line => line.startsWith('  '))
    .map(line => line.trim());
  const confirmLabel = 'Move';
  const answer = await vscode.window.showWarningMessage(
    `Move to “${folderName(folder)}”?`,
    {
      modal: true,
      detail:
        `These leave this folder and go to ${folder} together:\n\n${listing.join('\n')}\n\n` +
        'Ids stay the same. Each moved item gets the move time as its creation time.',
    },
    confirmLabel,
  );
  if (answer !== confirmLabel) return;

  const moved = await runGuide(['step', JSON.stringify({ ...payload, confirm: true })], {
    timeoutMs: 60_000,
    caller: 'user',
  });
  // The page took any message a triage run was reading off that run; its worker stops here.
  for (const [, messageId] of moved.matchAll(/^ {2}msg:(\S+)/gm)) {
    for (const worker of await stopWorkersFor(`message:${messageId}`, 'triage')) {
      log(`stopped the triage worker (pid ${worker.pid}) on msg:${messageId} — you moved it`);
    }
  }
  const what = 'task' in subject ? subject.task : `msg:${subject.message}`;
  activeSession().activity.record({
    kind: 'system',
    text: `you moved ${what} to ${folderName(folder)} (${listing.length} item(s) together)`,
    ...('task' in subject ? { taskId: shortTaskId(subject.task) } : {}),
  });
}

/** The task's name for a confirmation dialog and an activity line — the first of summary/ask that
 *  is actually written (`??` would keep an empty string, which is a dialog asking about “”). */
function taskLabel(taskId: string): string {
  const task = activeSession().lastSnapshot?.tasks.find(t => t.id === taskId);
  return [task?.summary, task?.ask].map(text => text?.trim()).find(text => text) ?? taskId;
}

/**
 * THE THREE STATE MOVES A READER OF THE BOARD MAKES ON A ROW — finish it, set it aside, bring it
 * back. Written together because they are one control group and their rules only make sense as a
 * set; each is a single `state` page call, the SAME page an agent uses, for the reason
 * `discardTask` gives above: one meaning of each state word, not two.
 *
 * EVERY ONE OF THEM CONFIRMS FIRST, like `discardTask` — USER RULING 2026-09-24: a mis-click on a
 * task button is too expensive to leave one-press. The earlier design charged no second press to a
 * reversible move (`reopenTask` is the way back for all three), and the ruling overrode it: an
 * accidental finish or discard is a task stamped done that never was, an accidental reopen is a
 * finished task handed back to a worker who does the work again. None of that is undone by a click
 * on `Reopen`, so the modal sits on all four moves now.
 *
 * Which control a row is offered is decided in the webview (`TaskRow.vue`), off the same state the
 * pill is painted from. The page's own refusals still stand behind that — a task with an open
 * question, on it or a subtask, cannot be finished — and travel
 * back through `intentFailed` into the board's error banner.
 *
 * The press costs a confirm, and the confirm does not cost a wait: each handler posts the sender's
 * `confirmed` frame right after the modal's label is picked, so the webview paints the move
 * optimistically while the `step` call is still in flight — optimism backs onto the confirmation,
 * not onto the click.
 */
async function finishTask(
  taskId: string,
  intentId?: string,
  sender?: vscode.Webview,
): Promise<void> {
  // `fromUser` is what the state page's done-escape turns on (see `runUserFinish` in step.ts).
  // The host is its only sender: an agent's bare `"to":"done"` is still refused and redirected to
  // the completion gate, which runs a check and wants a result per criterion. The user is not
  // walking around that gate — they are the party it defers to, and the task is stamped saying the
  // completion was theirs and unchecked.
  const confirmed = await confirmTaskAction(
    'Mark done',
    taskId,
    'It is marked finished as YOUR ruling: no check is run and no criterion is verified, and the ' +
      'task records it that way. Its unfinished subtasks are marked done with it. A finished ' +
      'task is never given to a worker again.',
    'Mark done',
  );
  if (!confirmed) return;
  // The user said yes — tell the webview BEFORE the write so its paint of the move comes up while
  // the `step` call is still in flight, then the repaint and the ack land on top of it in order.
  if (intentId && sender) post(sender, { type: 'confirmed', id: intentId });
  const payload = JSON.stringify({ page: 'state', task: taskId, to: 'done', fromUser: true });
  await runGuide(['step', payload], { timeoutMs: 30_000, caller: 'user' });
  activeSession().activity.record({
    kind: 'system',
    text: `you marked ${shortTaskId(taskId) ?? taskId} done`,
    taskId: shortTaskId(taskId),
  });
}

async function parkTask(taskId: string, intentId?: string, sender?: vscode.Webview): Promise<void> {
  // `feedback`, the tracker's "waiting on the user" state: live (the work is still owed) but never
  // served, because the router only ever hands out a task in `open` (`dfsLeaf`). That is exactly
  // what postponing means — off the queue without being thrown away — and the board already paints
  // it under `Parked` beside the question-held rows.
  const confirmed = await confirmTaskAction(
    'Postpone',
    taskId,
    'It stays on the board under Parked and keeps its history, but no worker is given it until ' +
      'you bring it back.',
    'Postpone',
  );
  if (!confirmed) return;
  if (intentId && sender) post(sender, { type: 'confirmed', id: intentId });
  const payload = JSON.stringify({ page: 'state', task: taskId, to: 'feedback' });
  await runGuide(['step', payload], { timeoutMs: 30_000 });
  activeSession().activity.record({
    kind: 'system',
    text: `you parked ${shortTaskId(taskId) ?? taskId}`,
    taskId: shortTaskId(taskId),
  });
}

async function stopTask(taskId: string, intentId?: string, sender?: vscode.Webview): Promise<void> {
  // Parking the running row is the stop: once it leaves `in_progress`, `enforceClaim` kills its
  // worker and the lane serves the next task.
  const confirmed = await confirmTaskAction(
    'Stop',
    taskId,
    'Its worker is stopped and the task moves to Parked with its history. Reopen puts it back ' +
      'in the queue.',
    'Stop',
  );
  if (!confirmed) return;
  if (intentId && sender) post(sender, { type: 'confirmed', id: intentId });
  const payload = JSON.stringify({ page: 'state', task: taskId, to: 'feedback' });
  await runGuide(['step', payload], { timeoutMs: 30_000 });
  activeSession().activity.record({
    kind: 'system',
    text: `you stopped ${shortTaskId(taskId) ?? taskId}`,
    taskId: shortTaskId(taskId),
  });
}

async function reopenTask(
  taskId: string,
  intentId?: string,
  sender?: vscode.Webview,
): Promise<void> {
  // The page knows what reopening a finished task costs and does it here too: the stale per-AC
  // checks are cleared and an audit note says the prior completion evidence no longer holds.
  const confirmed = await confirmTaskAction(
    'Reopen',
    taskId,
    'It goes back to the open queue and a worker can pick it up again — which is real work, paid ' +
      'for, on a task (perhaps) you did not mean to touch. On a finished task the stale per-criterion ' +
      'verification is cleared and an audit note records it.',
    'Reopen',
  );
  if (!confirmed) return;
  if (intentId && sender) post(sender, { type: 'confirmed', id: intentId });
  const payload = JSON.stringify({ page: 'state', task: taskId, to: 'open' });
  await runGuide(['step', payload], { timeoutMs: 30_000 });
  activeSession().activity.record({
    kind: 'system',
    text: `you reopened ${shortTaskId(taskId) ?? taskId}`,
    taskId: shortTaskId(taskId),
  });
}

/**
 * The USER clears an answered Mechanism B note off the board. Routed through the SAME `step` page
 * an agent would use rather than writing the row here, so the page's refusals (unanswered note,
 * already acknowledged) hold for the dashboard too. Never a delete — see
 * `ClaudeNoteRecord.acknowledged_at`.
 */
async function acknowledgeNote(noteId: string): Promise<void> {
  const payload = JSON.stringify({ page: 'note', noteId, acknowledge: true });
  await runGuide(['step', payload], { timeoutMs: 30_000 });
}

/**
 * THE USER ASKS SOMETHING BACK, from the note they are reading — see `followUpNote` in
 * `shared/protocol.ts` for why this is a captured MESSAGE and not another note.
 *
 * An empty ask files NOTHING: `followUpWords` returns `''` for one, because context with no
 * question in front of it is a recap addressed to no one.
 */
async function followUpNote(noteId: string, ask: string): Promise<void> {
  if (ask.trim() === '') return;
  const words = followUpWords(ask, await answeredNote(noteId));
  await runGuide(['capture-message', '-'], { stdin: words });
}

/**
 * THE ANSWER LEADS TO WORK, filed from the note the reader is looking at — see `createTaskFromNote`
 * in `shared/protocol.ts`.
 *
 * NO EMPTY-ASK GUARD, which is the one way this differs from `followUpNote` above: the note is the
 * subject, so a press with an empty box still has something to say. `taskFromNoteWords` never
 * returns `''`, so there is no capture here that could file nothing.
 */
async function taskFromNote(noteId: string, ask: string): Promise<void> {
  const words = taskFromNoteWords(ask, await answeredNote(noteId));
  await runGuide(['capture-message', '-'], { stdin: words });
}

/**
 * The note a capture is being sent FROM, read back out of the tracker rather than taken off the
 * webview's copy: the snapshot's `ask`/`answer` are what the board last painted, and these compose
 * the words that become a permanent message. Reading it here also makes a note that has since been
 * deleted (or a junk id) a refusal the user sees, instead of a message filed about nothing.
 *
 * Refusals reach the banner: `runIntent`'s caller reports a throw, and there is no state to undo
 * because nothing is written before the read succeeds.
 */
async function answeredNote(noteId: string): Promise<AnsweredNote> {
  const note = await findNoteById(await connectGuide(), noteId);
  if (!note) throw new Error(`no note ${noteId} on this tracker — it may have been removed`);
  if (note.answer === undefined) {
    throw new Error(`note ${noteId} has no answer yet, so there is nothing to act on`);
  }
  return { id: noteId, ask: note.ask, answer: note.answer };
}

/**
 * THE TRACKER ROOT IS A CHOICE — persisted per workspace as the active folder tab
 * (`ACTIVE_TAB_KEY`, written by `FolderTabs`).
 *
 * `workspaceState`, not `globalState`: which folder's board you are looking at belongs to the
 * window you picked it in. Two windows on two checkouts must not fight over one value.
 */

/** The user's picked root for this workspace, read once at activation and updated on every pick. */
let chosenRoot: string | undefined;

/**
 * Resolve the tracker root: the user's own pick → explicit setting → first workspace folder → cwd.
 *
 * The pick is FIRST. Before it existed this function started at `workspaceFolders[0]`, and because
 * the connect path created `.guide/` on its way in, opening the panel on a subdirectory silently
 * minted an empty tracker there — the "all my tasks are gone" report. Nothing is resolved by
 * searching upward either: adopting an ancestor's tracker without being asked is the same class of
 * surprise in the other direction. The user picks; this reports what they picked.
 */
function projectRootDir(): string {
  return resolveRootChoice({
    chosen: chosenRoot,
    configured: vscode.workspace.getConfiguration('progressHarness').get<string>('projectRoot'),
    workspaceFolder: vscode.workspace.workspaceFolders?.[0]?.uri.fsPath,
    cwd: process.cwd(),
  });
}

/** Whether the folder the board is pointed at holds a tracker. A read: it never creates one. */
function rootHasTracker(): boolean {
  return hasGuideDir(projectRootDir());
}

/**
 * The tracker connection for one open folder — the single `connect` its lanes use, so no
 * supervisor has to know roots exist.
 *
 * A root with no `.guide/` REJECTS rather than connects. Connecting is what created the folder, so
 * "connect and see" is not available here; the supervisors already treat a failed connect as "not
 * up yet" and retry on their own tick, which is exactly right for a root the user may be about to
 * put a task into.
 */
function connectToRoot(s: FolderSession): ReturnType<typeof connectGuide> {
  if (!hasGuideDir(s.root))
    return Promise.reject(
      new Error(
        `no tracker in ${s.root} — nothing to attach to (add a task here, or pick a root that has one)`,
      ),
    );
  return connectGuide(s.root);
}

/** The last finished scan per folder; `at: 0` asks for a fresh one on the next read. */
const rootScans = new Map<string, { at: number; roots?: TrackerRootOption[]; scanning?: boolean }>();

/** The picker's list from the last scan of the current folder, rescanned off the host thread once
 *  it is older than the config TTL so a folder created or removed on disk shows up without a
 *  reload; a scan that changes the list repaints. Never throws: before the first scan lands, or
 *  when it fails, the current folder alone is offered rather than losing the board. */
function trackerRoots(): TrackerRootOption[] {
  const root = projectRootDir();
  const scan = rootScans.get(root) ?? { at: 0 };
  rootScans.set(root, scan);
  if (!scan.scanning && Date.now() - scan.at >= CONFIG_TTL_MS) {
    scan.at = Date.now();
    scan.scanning = true;
    void enumerateRoots(root, fsScanIo(guideDirPath))
      .then(
        roots => {
          const changed = JSON.stringify(roots) !== JSON.stringify(scan.roots);
          scan.roots = roots;
          if (!changed) return;
          configSection.invalidate();
          void queueSnapshotPush();
        },
        (err: unknown) => {
          log(`root scan failed under ${root}: ${err instanceof Error ? err.message : String(err)}`);
        },
      )
      .finally(() => {
        scan.scanning = false;
      });
  }
  return (
    scan.roots ?? [
      {
        dir: root,
        kind: 'current',
        distance: 0,
        hasTracker: hasGuideDir(root),
        label: root,
        rel: '.',
      },
    ]
  );
}

/**
 * Point the board at another folder: persist the pick and make that folder ACTIVE, opening it if
 * this window does not have it open yet. The folder being left is not touched — its connection,
 * live watch, lanes and running workers carry on exactly as they were, and switching back shows
 * its live state without restarting anything.
 */
async function selectTrackerRoot(
  context: vscode.ExtensionContext,
  dir: string,
  preview = false,
): Promise<void> {
  const previous = projectRootDir();
  // Re-picking the folder on show is a no-op — also the second click of a double click, which
  // lands before the first click's frame has marked the new tab active (user, 2026-10-01).
  if (dir === previous && tabs().has(dir)) return;
  const relation = relationOf(previous, dir);
  const opened = sessions.has(dir);
  switchTiming = { root: dir, at: Date.now(), stale: 0 };
  // Where the synchronous switch spends its time, and whether that is our code (CPU) or the host
  // waiting on the OS (major page faults: memory swapped back in). 2026-10-01: the first frame took
  // 1.4–6.5 s on a host with 45 of 47 GB swap in use.
  const cpu = process.cpuUsage();
  const faults = process.resourceUsage().majorPageFault;
  const steps: string[] = [];
  let mark = switchTiming.at;
  const step = (name: string) => {
    const now = Date.now();
    steps.push(`${name} ${now - mark}`);
    mark = now;
  };
  // A folder picked from the root list becomes a tab too; one already a tab is only activated.
  // Active at once; the save is awaited only after the paint.
  const saved = tabs().activate(dir, preview);
  chosenRoot = dir;
  step('tab');
  const s = openSession(context, dir);
  step('session');
  setGuideRuntime(dir);
  step('runtime');
  // INSTANT: a folder that is already running paints what its live session last read, now, with
  // the tab strip as it is after this switch — the fresh read below only corrects it.
  // A folder never read here paints its own blank board, still reading: the previous folder's
  // lists must not stay up under the new tab until the read lands (or for good, if it fails).
  // The config section is the last one held, whatever folder it was read for: a fresh read is
  // synchronous disk work that held this frame 0.7–5.5 s (2026-10-01), and the fresh board read
  // below repaints it with this folder's own.
  const held = configSection.peek();
  const shown = switchBoard(
    s.lastSnapshot,
    trackerPendingSnapshot(held ? { ...held, rootHasTracker: hasGuideDir(dir) } : undefined),
  );
  step('board');
  postBoard(panel?.webview, shown);
  step('panel');
  postBoard(boardView?.webview, shown);
  step('view');
  const used = process.cpuUsage(cpu);
  const switched = [
    `SWITCH to ${dir}: first frame after ${Date.now() - switchTiming.at} ms (${steps.join(', ')} ms; cpu ${Math.round((used.user + used.system) / 1000)} ms, ${process.resourceUsage().majorPageFault - faults} major page faults)`,
    `board switched to ${dir} from ${previous} (${relation ?? 'unrelated'}) — ${
      opened ? 'already open here, still running as it was' : 'opened'
    }; ${previous} keeps running`,
  ];
  // Into BOTH folders' logs: each log otherwise held only the switches away from its folder, which
  // read as the same switch repeated (user, 2026-10-01).
  for (const line of switched) log(line);
  setLogFileRoot(dir);
  for (const line of switched) appendLogLine(line);
  // The read-through history cache belongs to the dialog of the folder it was read for.
  resetActivityHistory();
  // Not awaited: the intent settles on the instant frame, so the webview's controls stay live
  // while the fresh read (seconds, 2026-09-30) fills the board in.
  void queueSnapshotPush();
  await saved;
}

/**
 * "ADD FOLDER": the OS folder dialog, and the picked folder as the active tab. A folder holding a
 * `.guide/` is imported as it is; one without gets a fresh one, said out loud because a folder
 * quietly gaining a tracker is the failure `createTrackerForWrite` exists to prevent. A folder
 * already open is only switched to.
 */
async function addFolderTab(context: vscode.ExtensionContext): Promise<void> {
  const picked = await vscode.window.showOpenDialog({
    canSelectFiles: false,
    canSelectFolders: true,
    canSelectMany: false,
    openLabel: 'Open as a tab',
    title: 'Add a folder to Progress — its .guide is imported, or created if it has none',
  });
  const dir = picked?.[0]?.fsPath;
  if (!dir) return;
  const outcome = await tabs().add(dir);
  log(`folder tab ${outcome}: ${dir}`);
  if (outcome === AddOutcome.created) {
    vscode.window.showInformationMessage(
      `Progress: ${dir} had no tracker — started a new one there.`,
    );
  }
  await selectTrackerRoot(context, dir);
}

/** Close one tab: its session goes (`closeSession`), and the board moves if it was on it. */
async function closeFolderTab(context: vscode.ExtensionContext, root: string): Promise<void> {
  const wasActive = root === projectRootDir();
  const active = await tabs().close(root);
  log(`folder tab closed: ${root}`);
  if (wasActive) await selectTrackerRoot(context, active);
  else await queueSnapshotPush();
}

async function renameFolderTab(root: string, name: string): Promise<void> {
  await tabs().rename(root, name);
  await queueSnapshotPush();
}

/**
 * CLOSE A TRACKER FOLDER in this window: its live watch, ownership turn and three lanes stop, and
 * its claim on the folder is let go so another window may take it. A worker already running there
 * is not touched — like a pause, it finishes and writes its result to that folder's tracker.
 */
async function closeSession(root: string): Promise<void> {
  const s = sessions.get(root);
  if (!s) return;
  s.closed = true;
  stopBoardWatch(s);
  stopOwnershipWatch(s);
  await Promise.all([
    s.triageSupervisor?.stop(),
    s.taskSupervisor?.stop(),
    s.validateSupervisor?.stop(),
  ]);
  releaseOwnership(root, thisWindow());
  sessions.delete(root);
  log(`closed ${root} — its lanes are stopped; a worker already running there finishes on its own`);
}

/** The tab strip for a snapshot. Empty before the tabs are restored (activation still in flight). */
function tabViews(): FolderTab[] {
  return folderTabs?.views(tabStatus) ?? [];
}

/** One tab's indicator: a worker running in that folder, a lane of it under supervision, and its
 *  open questions for the user and the answers waiting for them. */
function tabStatus(root: string): TabStatus {
  const s = sessions.get(root);
  return {
    working: s ? claimsHere(s).length > 0 : false,
    supervised: s ? Object.keys(s.supervised).length > 0 : false,
    // Paused by another window's ownership is not the user's pause: the ! badge says that one.
    state: !s ? 'stopped' : s.paused && !s.pausedByOwnership ? 'paused' : 'running',
    questions: s?.openQuestions ?? null,
    answers: s?.readyAnswers ?? null,
    flow: s?.flow ?? null,
    ...(s ? tabBlocked(s) : {}),
  };
}

/** Why a folder's lanes are not starting, for its tab: another window holds it, or — in the
 *  background, where the board does not show it — the error its lanes last hit. */
function tabBlocked(s: FolderSession): { blocked?: string } {
  if (s.ownership.state !== Ownership.owner) return { blocked: s.ownership.detail };
  if (!isActive(s) && s.stickyError) return { blocked: s.stickyError };
  return {};
}

/**
 * A BACKGROUND TAB'S QUESTION COUNT AND NOTIFICATIONS, re-read on its own tracker writes. The
 * active folder's count comes with every snapshot; a folder in the background is not snapshotted,
 * so its tab would show the count from when it was last looked at. The board is repainted only
 * when the number moved. Its events are raised here, as they happen, and the baseline moves with
 * them — so switching to the folder later replays none of them.
 */
async function refreshTabQuestions(s: FolderSession): Promise<void> {
  if (!hasGuideDir(s.root)) return;
  try {
    const { counts, questions: asked, notes } = await getBoardData(s.root);
    notifyOtherFolderEvents(s, {
      root: s.root,
      counts: {
        open: counts?.open ?? null,
        active: counts?.active ?? null,
        validating: counts?.validating ?? null,
      },
      questions: asked,
      notes,
    });
    const questions = counts?.questions ?? null;
    const answers = counts ? notes.length : null;
    const flow = flowOf(counts);
    if (
      questions === s.openQuestions &&
      answers === s.readyAnswers &&
      JSON.stringify(flow) === JSON.stringify(s.flow)
    )
      return;
    s.openQuestions = questions;
    s.readyAnswers = answers;
    s.flow = flow;
    await queueSnapshotPush();
  } catch (err) {
    log(
      `could not read ${s.root} for its tab: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/** (Re)attach one folder's live subscription and lanes. A folder with no tracker gets neither:
 *  there is nothing to subscribe to, and opening one would create it. */
function attachSession(s: FolderSession): void {
  if (!hasGuideDir(s.root)) return;
  void releaseStrandedHolds(s);
  // A background folder is read once now, not first on its next tracker write: its tab must not
  // sit blank (or green over no numbers) until something there happens to change.
  if (!isActive(s)) void refreshTabQuestions(s);
  try {
    // One subscription at a time: re-attaching over a live one would orphan its live query. An
    // EXISTING watch is told to look again instead: it holds no timer, so a watch created against
    // a root whose tracker was not up yet would otherwise never attach (see `watchBoard`).
    if (s.boardWatch) s.boardWatch.retry();
    else
      s.boardWatch = watchBoard(() => {
        scheduleLivePush(s);
      }, s.root);
  } catch (err) {
    reportBoardIssue(
      `live tracker subscription failed: ${err instanceof Error ? err.message : String(err)}`,
      s,
    );
  }
  if (!s.paused) {
    s.triageSupervisor?.start();
    s.taskSupervisor?.start();
    s.validateSupervisor?.start();
  }
}

/**
 * Tasks the previous host's workers were holding when they died (or were just reaped) go back to
 * the pool — `in_progress` is a claim by a running process, and those processes are gone. Done on
 * attach rather than in `activate`, because it needs a tracker connection and activation runs
 * before the root is known to have one. Once only: the list is taken, not read.
 */
async function releaseStrandedHolds(s: FolderSession): Promise<void> {
  if (strandedSubjects.length === 0) return;
  const subjects = strandedSubjects;
  strandedSubjects = [];
  try {
    const db = await connectToRoot(s);
    for (const released of await releaseStrandedTasks(db, subjects, parkRepeatedRelease(s))) {
      const line = `released ${released.id} "${released.title}" — the worker holding it is gone; it stays in progress, first in line`;
      log(line);
      s.activity.record({ kind: 'system', text: line, taskId: released.id });
    }
    void queueSnapshotPush();
  } catch (err) {
    // The tracker is not up yet (or this root has none). Put them back: the next attach — a root
    // switch, a resume, a tracker created by adding a task — is a better moment than never.
    strandedSubjects = subjects;
    log(
      `could not release the previous window's held tasks yet: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * The ONE place a tracker is brought into existence by this extension: the user added a task in a
 * folder that has none. Creating it is the direct consequence of that action, so it is done
 * without a second prompt — and said out loud, in the output channel and on screen, because a
 * folder quietly gaining a tracker is precisely the failure this whole task is about.
 */
function createTrackerForWrite(s: FolderSession): void {
  const root = s.root;
  if (hasGuideDir(root)) return;
  const dir = createGuideDir(root);
  log(`created a new tracker at ${dir} — asked for by adding a task in this folder`);
  vscode.window.showInformationMessage(
    `Progress: started a new tracker in ${root} (${dir}) — your first task goes here.`,
  );
  // `rootHasTracker` and the picker's list just changed on disk under the same root, so the cached
  // scan is now the answer to the question as it stood one line ago.
  invalidateConfigSection();
}

/**
 * THE CONFIG HALF OF A SNAPSHOT: everything a tracker write cannot change.
 *
 * Settings (profiles, roles, the active account, the watch flag), the CLI accounts found on disk,
 * the discovered model rosters and the tracker-root scan. Split out so it can be cached as one
 * thing and rebuilt on the events that actually move it — see `configSection` below.
 */
function readConfigSection(): {
  dev: NonNullable<BoardSnapshot['dev']>;
  rootHasTracker: boolean;
  roots: TrackerRootOption[];
} {
  // Each call timed: a folder switch spent 0.7–5.5 s here on 2026-10-01 with wall far over CPU.
  const started = Date.now();
  const spent: string[] = [];
  const timed = <T>(name: string, read: () => T): T => {
    const at = Date.now();
    const value = read();
    spent.push(`${name} ${Date.now() - at}`);
    return value;
  };
  const assignments = timed('assignments', buildAssignments);
  const profiles = timed('profiles', loadProfiles);
  // Discover which models each in-use backend (claude/opencode CLI) offers, so the dashboard can
  // pick per-role models from reality instead of asking users to type ids they may not know.
  // paint the cached/fallback roster immediately, then refresh once discovery settles.
  const modelChoices: ModelChoice[] = [];
  timed('models', () => {
    for (const backend of new Set(profiles.map(p => p.backend))) {
      modelChoices.push({ backend, ...modelsFor(backend) });
    }
  });
  const section = {
    roots: timed('roots', trackerRoots),
    rootHasTracker: hasGuideDir(projectRootDir()),
    dev: {
      guideCmd: 'in-process tracker',
      profiles,
      laneChains: timed('laneChains', loadLaneChains),
      mcpAccounts: mcpHub?.accounts() ?? [],
      disabledProfiles: timed('disabled', () => loadDisabledProfiles()),
      observedIncapable: timed('incapable', loadObservedIncapable),
      activeProfile: activeProfile(),
      accounts: timed('accounts', accountsWithAuth),
      backends: timed('backends', () =>
        BACKENDS.map(b => ({
          id: b.id,
          label: b.label,
          path: findBin(b),
          addsAccounts: !!b.auth?.accountsRoot,
        })),
      ),
      validateEnabled: !!assignments.validate,
      watchEnabled: vscode.workspace
        .getConfiguration('progressHarness')
        .get<boolean>('watchEnabled', false),
      notifications: loadNotificationSettings(),
      agentExtras: agentExtrasFor(projectRootDir()),
      modelChoices,
      modelsLoading: modelsLoading(),
    },
  };
  const took = Date.now() - started;
  if (took > 100) log(`CONFIG read took ${took} ms (${spent.join(', ')} ms)`);
  return section;
}

/** The skill and plugin switches every spawned agent follows (`plugins.ts`); skills per folder. */
function loadAgentChoice(): AgentChoice {
  const config = vscode.workspace.getConfiguration('progressHarness');
  return {
    skillsOff: config.get<Record<string, string[]>>('skillsOffByFolder', {}),
    pluginsOn: config.get<string[]>('pluginsOn', []),
    claudeMdExcludes: config.get<string[]>('claudeMdExcludes', []),
  };
}

function applyAgentChoice(): void {
  setAgentChoice(loadAgentChoice());
  setConfiguredBins(configuredBins());
}

/** Switch skill `name` on or off for the folder at `root` only. */
async function switchSkill(root: string, name: string, on: boolean): Promise<void> {
  const byFolder = { ...loadAgentChoice().skillsOff };
  const list = (byFolder[root] ?? []).filter(n => n !== name);
  if (!on) list.push(name);
  if (list.length) byFolder[root] = list.sort();
  else delete byFolder[root];
  await vscode.workspace
    .getConfiguration('progressHarness')
    .update('skillsOffByFolder', byFolder, vscode.ConfigurationTarget.Global);
  applyAgentChoice();
  invalidateConfigSection();
}

/** Switch plugin `id` on or off for every agent. */
async function switchPlugin(id: string, on: boolean): Promise<void> {
  const list = loadAgentChoice().pluginsOn.filter(n => n !== id);
  if (on) list.push(id);
  await vscode.workspace
    .getConfiguration('progressHarness')
    .update('pluginsOn', list.sort(), vscode.ConfigurationTarget.Global);
  applyAgentChoice();
  invalidateConfigSection();
}

/** What the machine offers agents in each folder (its own project skills and plugins differ), read
 *  the first time the board shows a folder and on the Profiles tab's Reload button. */
const extrasByRoot = new Map<string, { plugins: PluginEntry[]; skills: SkillEntry[] }>();
const extrasScanning = new Set<string>();

/** The Profiles tab's skills and plugins for the folder at `root`; starts its scan if never read. */
function agentExtrasFor(root: string): AgentExtras {
  if (!extrasByRoot.has(root)) void reloadExtras(root);
  const choice = loadAgentChoice();
  return {
    ...(extrasByRoot.get(root) ?? { plugins: [], skills: [] }),
    root,
    skillsOff: choice.skillsOff[root] ?? [],
    pluginsOn: choice.pluginsOn,
    scanning: extrasScanning.has(root),
  };
}

async function reloadExtras(root = projectRootDir()): Promise<void> {
  if (extrasScanning.has(root)) return;
  extrasScanning.add(root);
  invalidateConfigSection();
  void queueSnapshotPush();
  try {
    // The scan starts with sync readdir/stat/readFile; run it after the caller (the config read
    // inside activate) returns, so it does not lengthen that block.
    await new Promise<void>(r => setImmediate(r));
    const extras = await scanExtras({ root, profiles: loadProfiles() });
    extrasByRoot.set(root, extras);
    setKnownSkills(root, extras.skills.map(s => s.name));
    void tagFolderSkills(root, extras.skills);
  } catch (err) {
    extrasByRoot.set(root, extrasByRoot.get(root) ?? { plugins: [], skills: [] });
    log(`could not read skills and plugins for ${root}: ${String(err)}`);
  } finally {
    extrasScanning.delete(root);
    invalidateConfigSection();
    void queueSnapshotPush();
  }
}

/** The skills a lane on `profile` is offered in `root`: its CLI lists them, the folder has them on.
 *  Undefined before the folder's scan, so the brief's tag line is not narrowed to nothing. */
function laneSkills(root: string, profile: Profile): string[] | undefined {
  const skills = extrasByRoot.get(root)?.skills;
  if (!skills?.length) return undefined;
  const on = new Set(skillsOnFor(root));
  return skills
    .filter(s => on.has(s.name) && s.from.includes(profile.backend))
    .filter(s => profile.backend !== 'claude' || s.accounts.includes(profile.name))
    .map(s => s.name);
}

/** Syncs the folder's skills to its tracker, which files a tagging task for new and changed ones
 *  (`skill-tags.ts`). Built-in descriptions are read on the first claude lane step that answers. */
async function tagFolderSkills(root: string, skills: SkillEntry[]): Promise<void> {
  const claude = BACKENDS.find(b => b.id === 'claude');
  const bin = claude ? findBin(claude) : null;
  const runs = describeRuns(loadProfiles(), loadLaneChains(), loadDisabledProfiles());
  try {
    await syncSkillCatalog(tagInput(skills), {
      step: payload => runGuide(['step', JSON.stringify(payload)], { root, timeoutMs: 60_000, caller: 'host' }),
      ...(bin && runs.length ? { describe: builtinDescriber(bin, runs) } : {}),
      cliVersion: bin ? await cliVersion(bin) : '',
      log,
    });
  } catch (err) {
    log(`could not tag skills for ${root}: ${String(err)}`);
  }
}

/** The user's notification switches; every one defaults on, as `package.json` declares. */
function loadNotificationSettings(): NotificationSettings {
  const config = vscode.workspace.getConfiguration('progressHarness');
  const on = (kind: NotificationKind): boolean =>
    config.get<boolean>(`notifications.${kind}`, true);
  return {
    allTasksDone: on(NotificationKind.allTasksDone),
    responses: on(NotificationKind.responses),
    questions: on(NotificationKind.questions),
  };
}

/** Raise a notification for every switched-on event this snapshot shows over the folder's last one. */
function notifyBoardEvents(
  s: FolderSession,
  snapshot: BoardSnapshot,
  settings: NotificationSettings,
): void {
  const facts = notificationFacts(snapshot);
  const notices = noticesFor(s.lastNotificationFacts, facts, settings);
  s.lastNotificationFacts = facts;
  for (const notice of notices) {
    log(`notification (${notice.kind}): ${notice.text}`);
    void vscode.window
      .showInformationMessage(`Progress: ${notice.text}`, 'Show the board')
      .then(picked => {
        if (picked) showHarness();
      });
  }
}

/** `notifyBoardEvents` for a folder the board is not showing: says which folder, and opens it. */
function notifyOtherFolderEvents(s: FolderSession, read: NotificationSource): void {
  const facts = notificationFacts(read);
  const notices = noticesFor(s.lastNotificationFacts, facts, loadNotificationSettings());
  s.lastNotificationFacts = facts;
  const folder = tabViews().find(t => t.root === s.root)?.name ?? folderName(s.root);
  for (const notice of notices) {
    const { message, button } = otherFolderNotice(notice, folder);
    log(`notification (${notice.kind}) [${s.root}]: ${notice.text}`);
    void vscode.window.showInformationMessage(message, button).then(async picked => {
      if (!picked || !hostContext) return;
      await selectTrackerRoot(hostContext, s.root);
      showHarness();
    });
  }
}

/** Five seconds: long enough that a lane writing rows several times a second stops paying for a
 *  config+disk pass on each one, short enough that a `.guide/` folder made by another process —
 *  which fires no event here — still turns up in the picker while the reader is looking at it. */
const CONFIG_TTL_MS = 5_000;
const configSection = cachedFor(CONFIG_TTL_MS, readConfigSection);

/** Re-read the settings half on the next snapshot. Called wherever the host CHANGES it. */
export function invalidateConfigSection(): void {
  configSection.invalidate();
  invalidateAccounts();
  for (const scan of rootScans.values()) scan.at = 0;
}

/** Build the ACTIVE folder's dashboard snapshot by querying the vendored tracker in-process. */
async function buildSnapshot(s = activeSession()): Promise<BoardSnapshot> {
  const root = s.root;
  // A background read of another folder (`preloadFolders`) must not move the active runtime or log.
  const active = isActive(s);
  if (active) {
    setGuideRuntime(root);
    setLogFileRoot(root);
  }
  const projectDir = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? null;
  // Who is signed in is asked in the background, never awaited: this frame paints what is already
  // known (`peek`), and the probe repaints only if it learned something new. The cache holds an
  // answer for a minute, so a board repainting several times a second spawns nothing.
  void refreshAuthStatuses();
  // Settings, accounts and the root scan come from the config cache: none of them can be changed
  // by a tracker write, and re-reading them on every work-log line was synchronous disk work on
  // the extension host thread several times a second (see `config-cache.ts`).
  // The cache holds one folder: a background read borrows it rather than evicting the active one.
  const held = active ? undefined : configSection.peek();
  const config = held ? { ...held, rootHasTracker: hasGuideDir(root) } : configSection.read(root);
  const { roots, dev } = config;
  const hasTracker = config.rootHasTracker;
  // A root with no tracker is NOT read: `getBoardData` connects, and connecting is what used to
  // mint `.guide/` in whatever folder the panel happened to open on. An empty board with the
  // picker on it is the honest answer — and the counts are empty by default, as asked.
  const {
    counts,
    tasks,
    questions,
    answeredQuestions,
    notes,
    findings,
    resolvedFindings,
    findingSettings,
    inbox,
    workLogs,
    liveLane,
    nextTask,
    error: boardError,
  } = hasTracker
    ? await getBoardData(root)
    : {
        counts: null,
        tasks: [],
        questions: [],
        answeredQuestions: undefined,
        notes: [],
        findings: [],
        resolvedFindings: undefined,
        findingSettings: undefined,
        inbox: undefined,
        workLogs: [],
        liveLane: null,
        nextTask: null,
        error: null,
      };
  // The workers' own progress/finding/decision lines, off rows this read already had in hand. No
  // extra query: `foldWorkLog` ignores every line it has folded before.
  // The set says which of these tasks a harness lane actually held, so a line written by another
  // session against the same tracker is marked rather than read as this harness's own work.
  // A worker's own work-log line is proof it is alive and working — feed it to the quiet clock too.
  for (const line of s.activity.foldWorkLog(workLogs, undefined, harnessHeldTasks())) {
    // BOTH pieces of state: the board row the user reads, and the runtime clock that decides
    // whether this run gets judged. Updating only the first is how a worker was painted as working
    // and reported as "quiet for 601s" in the same minute (2026-09-17).
    for (const lane of noteTrackerWrite(line.taskId, line.at)) noteWorkerActivity(lane);
  }
  // The "finished" tile, fed off the read this snapshot already did: the tracker's all-time `done`
  // total goes in, the RISES in it come out as this window's completions (see activity.ts). Fed
  // only on a healthy read — a failed one reports no total, and a missing total must not be read
  // as the count dropping to zero.
  // EVERY CHANGE OF KIND, RECORDED. Not every snapshot — see board-diagnostics.ts — but a board
  // that stops holding work now leaves a line saying what it held a moment ago and which root and
  // connection it was reading when it stopped.
  const facts: BoardReadFacts = {
    root,
    hasTracker,
    connected: counts !== null,
    connection: describeStore(root),
    error: boardError ?? null,
    tasks: tasks.length,
    questions: questions.length,
    remaining: counts?.remaining ?? null,
    done: counts?.done ?? null,
  };
  const delta = boardReadDelta(s.lastBoardFacts, facts);
  if (delta) log(delta);
  s.lastBoardFacts = facts;
  if (counts?.done !== undefined) s.activity.noteDoneTotal(counts.done);
  if (counts?.fulfilled !== undefined) s.activity.noteFulfilledTotal(counts.fulfilled);
  if (counts !== null && !boardError) s.stickyError = null;
  else if (boardError) s.stickyError = boardError;
  if (counts) {
    s.openQuestions = counts.questions ?? null;
    s.readyAnswers = notes.length;
    s.flow = flowOf(counts);
  }
  const snapshot: BoardSnapshot = {
    connected: counts !== null,
    projectDir,
    root,
    rootHasTracker: hasTracker,
    roots,
    tabs: tabViews(),
    error: s.stickyError,
    // `?? null`, never `?? 0`: a failed or skipped tracker read has NO numbers, and printing zeros
    // for them drew an empty folder over a tracker holding 46 open tasks (2026-09-17). Only
    // `doneSession` is the host's own count, known whether or not the tracker answered.
    counts: {
      open: counts?.open ?? null,
      active: counts?.active ?? null,
      validating: counts?.validating ?? null,
      blocked: counts?.blocked ?? null,
      remaining: counts?.remaining ?? null,
      parked: counts?.parked ?? null,
      questions: counts?.questions ?? null,
      doneSession: s.activity.doneThisSession(),
      triaging: counts?.triaging ?? null,
      unprocessed: counts?.unprocessed ?? null,
      unfulfilled: counts?.unfulfilled ?? null,
      fulfilledSession: s.activity.fulfilledThisSession(),
    },
    tasks,
    questions,
    ...(answeredQuestions ? { answeredQuestions } : {}),
    notes,
    findings,
    ...(resolvedFindings ? { resolvedFindings } : {}),
    ...(findingSettings ? { findingSettings } : {}),
    ...(inbox ? { inbox } : {}),
    // The workers list is painted from the host's own worker registry, NOT rebuilt empty here: a
    // running worker has to survive every repaint this snapshot competes with (the live tracker
    // subscription pushes one on every write), or its row blinks in and out while it runs.
    agents: agentsWithTaskSummaries(s, tasks),
    activity: s.activity.feed(),
    lane: laneState(s, liveLane, {
      taskId: nextTask?.id ?? null,
      taskSummary: nextTask?.summary ?? null,
      resuming: nextTask?.resuming ?? false,
      messages: counts?.unprocessed ?? 0,
    }),
    ownership: s.ownership,
    dev,
  };
  s.lastSnapshot = snapshot;
  notifyBoardEvents(s, snapshot, dev.notifications);
  return snapshot;
}

/**
 * The worker rows the board paints, each carrying the SUMMARY of the task it is on. The worker
 * registry knows the task id; the summary lives on the task rows this snapshot just read, so they
 * are joined here rather than by the webview — the board is a renderer, and "which task is this"
 * should not be a lookup it has to get right.
 */
function agentsWithTaskSummaries(s: FolderSession, tasks: BoardTask[]): BoardAgent[] {
  // oxlint-disable-next-line typescript/prefer-nullish-coalescing -- `||` is the point here: an EMPTY string (or 0) falls back too, which `??` would keep.
  const summaries = new Map(tasks.map(t => [t.id, t.summary?.trim() || t.ask.trim()]));
  return agentsHere(s).map(a =>
    a.taskId && summaries.has(a.taskId) ? { ...a, taskSummary: summaries.get(a.taskId) } : a,
  );
}

/**
 * THE FIRST PAINT, WITHOUT THE TRACKER. A cold connect has taken 4–5 s (harness.log, 2026-09-26),
 * and settings, accounts, folder tabs and workers need none of it — so they are sent before the
 * read returns rather than behind it. Every tracker-backed part stays in its loading state until
 * the full frame lands (`trackerPending`, see `boot.ts`).
 */
function trackerPendingSnapshot(
  config: ReturnType<typeof readConfigSection> = configSection.read(activeSession().root),
): BoardSnapshot {
  const s = activeSession();
  return {
    connected: false,
    trackerPending: true,
    projectDir: vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? null,
    root: s.root,
    rootHasTracker: config.rootHasTracker,
    roots: config.roots,
    tabs: tabViews(),
    error: s.stickyError,
    counts: unreadCounts(s),
    tasks: [],
    questions: [],
    notes: [],
    findings: [],
    agents: agentsWithTaskSummaries(s, []),
    activity: s.activity.feed(),
    lane: laneState(s, null),
    ownership: s.ownership,
    dev: config.dev,
  };
}

/**
 * The first paint's read, bounded: never leave the board hanging on a cold daemon open. The read
 * goes through the pump like every other, so it is the ONE read that paints. A separate
 * `buildSnapshot` raced here kept running after the timeout while the boot's push started a second
 * read beside it: the first finished, logged its `BOARD` line and was dropped, and the frame waited
 * 1.8 s for the second (2026-10-14).
 */
async function boundedPush(): Promise<void> {
  let handle: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    handle = setTimeout(() => {
      reject(
        new Error(
          `tracker did not answer within ${HOST_BOOT_BUDGET_MS / 1000}s of starting; retrying in the background`,
        ),
      );
    }, HOST_BOOT_BUDGET_MS);
  });
  try {
    await Promise.race([queueSnapshotPush(), timeout]);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log(`BOOT ${message}`);
    const s = activeSession();
    s.stickyError = message;
    // Workers still come from the registry even here: a slow tracker read must not erase the row
    // of a worker that is running perfectly well.
    const shown: BoardSnapshot = {
      connected: false,
      projectDir: null,
      // The picker survives a failed read on purpose: pointing the board at another root is often
      // the FIX for whatever the read failed on, and a blank board with no picker offers no way out.
      root: s.root,
      rootHasTracker: rootHasTracker(),
      roots: trackerRoots(),
      tabs: tabViews(),
      error: message,
      counts: unreadCounts(s),
      tasks: [],
      questions: [],
      notes: [],
      findings: [],
      agents: agentsWithTaskSummaries(s, []),
      activity: s.activity.feed(),
      lane: laneState(s, null),
      ownership: s.ownership,
    };
    postBoard(panel?.webview, shown);
    postBoard(boardView?.webview, shown);
  } finally {
    clearTimeout(handle);
  }
}

/**
 * The lane rollup the Board paints. Each lane's phase is the SUPERVISOR's own state — the object
 * that actually decides whether a worker spawns — not a guess re-derived from the tracker counts
 * (a task being `in_progress` says nothing about whether this window's lane is able to serve one).
 * The user's pause wins over both phases, because when it is on neither lane is attached at all.
 */
/** Parallel lanes for the board: ON while the task supervisor runs more than one lane. */
const bare = (id: string): string => shortTaskId(id) ?? id;

function parallelView(s: FolderSession): ParallelView {
  const v = s.taskSupervisor?.parallelView();
  const impossible = parallelStatus(s.root).impossible;
  return {
    on: (v?.lanes ?? 1) > 1,
    ...(impossible && { impossible }),
    ...(v?.lanesWhy !== undefined && { lanesWhy: v.lanesWhy }),
    ...(v && { wanted: v.wanted, lanes: v.lanes }),
    // The supervisor keys by record id (`task:x`); the board, agents and tasks all use the bare id,
    // and a mismatch left the flow's lane hover empty and doubled a lane in Right Now (2026-11-14).
    taskLanes: (v?.taskLanes ?? []).map(l => ({ ...l, taskId: bare(l.taskId) })),
    weave: v?.weave
      ? {
          ...v.weave,
          queue: v.weave.queue.map(bare),
          held: v.weave.held.map(bare),
          ...(v.weave.current && { current: { ...v.weave.current, taskId: bare(v.weave.current.taskId) } }),
          ...(v.weave.question && { question: { ...v.weave.question, tasks: v.weave.question.tasks.map(bare) } }),
        }
      : { queue: [], held: [] },
  };
}

function laneState(
  s: FolderSession,
  waitingAgent: null | string,
  nextUp?: LaneState['nextUp'],
): LaneState {
  const { paused, supervised, laneReasons } = s;
  const phase = (state: string | undefined): LanePhase => {
    if (paused) return LanePhase.paused;
    if (state === 'working') return LanePhase.working;
    if (state === 'held') return LanePhase.held;
    if (state === 'supervised') return LanePhase.supervised;
    // `stopped` here means "not up yet" (activation still in flight), which reads as idle.
    return LanePhase.idle;
  };
  // A lane whose LAST RUN is being judged is not "working" (the worker has exited) and not "idle"
  // (it has work and knows which). It is painted apart, over whatever its supervisor says.
  const phaseOf = (role: WorkerRole, state: string | undefined): LanePhase =>
    !paused && supervised[role]?.ended ? LanePhase.supervised : phase(state);
  const task = phaseOf('task', s.taskSupervisor?.state());
  const triage = phaseOf('triage', s.triageSupervisor?.state());
  const validate = phaseOf('validate', s.validateSupervisor?.state());
  return {
    paused,
    finishing: paused && agentsHere(s).some(a => a.alive),
    stopping: s.stopping,
    workersAlive: claimsHere(s).length,
    foreignWorkers: claimsHere(s).filter(c => c.instance !== INSTANCE_ID).length,
    elsewhere: workersElsewhere(aliveClaims(), s.root, dir => folderTabs?.has(dir) ?? false),
    task,
    triage,
    validate,
    validatePending: s.validateSupervisor?.pending() ?? 0,
    parallel: parallelView(s),
    // Only for a lane that IS held: a stale reason next to a running lane would be worse than none.
    laneReason: {
      ...(task !== LanePhase.working && laneReasons.task ? { task: laneReasons.task } : {}),
      ...(triage !== LanePhase.working && laneReasons.triage ? { triage: laneReasons.triage } : {}),
      ...(validate !== LanePhase.working && laneReasons.validate
        ? { validate: laneReasons.validate }
        : {}),
    },
    offline: offlineSince(),
    // ACCOUNTS ON HOLD, and what will run in their place — resolved fresh every frame, so a rule
    // the user adds while a cap is running shows up without a reload (see `limitViews`).
    limits: limitViews({
      assignments: buildAssignments(),
      profiles: loadProfiles(),
      chains: loadLaneChains(),
      disabledProfiles: loadDisabledProfiles(),
    }),
    // EACH LANE'S CHAIN AS WALKED, so the lane's row can show what it tried before what it runs.
    // The walk its latest worker was spawned from, so a switch flipped mid-run does not repaint the
    // lane as running something it is not (see `runTraces`).
    chains: laneChainTraces(s),
    // Only for a lane that HAS a worker being judged. See `LaneSupervision`.
    supervised: {
      ...(supervised.task ? { task: supervised.task } : {}),
      ...(supervised.triage ? { triage: supervised.triage } : {}),
      ...(supervised.validate ? { validate: supervised.validate } : {}),
    },
    waitingAgent,
    nextUp,
  };
}

/** Every lane's chain, walked for the board — see `chainTrace`. A lane whose worker is still
 *  running shows the walk that worker was started from (`runTraces`), unless the step it runs has
 *  since been capped (`traceStillRunning`); every other lane walks live, as its next spawn will.
 *  One read of the settings and the profiles for all three lanes, because this runs on every frame. */
function laneChainTraces(s: FolderSession): {
  task?: ChainStepView[];
  triage?: ChainStepView[];
  validate?: ChainStepView[];
} {
  const chains = loadLaneChains();
  const profiles = loadProfiles();
  const disabledProfiles = loadDisabledProfiles();
  const out: { task?: ChainStepView[]; triage?: ChainStepView[]; validate?: ChainStepView[] } = {};
  const alive = agentsHere(s).filter(a => a.alive);
  const working = new Set(alive.map(a => a.role));
  for (const role of ALL_ROLES) {
    const steps = stepsFor(chains, role);
    if (!steps.length) continue;
    const trace = role === 'task' ? s.taskRuns.latestTrace() : s.runTraces[role];
    const ran = working.has(role) ? traceStillRunning(trace) : undefined;
    out[role] = ran ?? chainTrace({ role, steps, profiles, disabledProfiles });
  }
  return out;
}

/**
 * The counts for a snapshot whose tracker read did NOT happen — every number unknown, not zero.
 * Zeros here are the 2026-09-17 report verbatim: a board reading 0 ready / 0 questions over a
 * tracker holding 46 open tasks, because a failed read arrived as a claim. `doneSession` is the
 * one number this host owns itself (it counts returns, not rows), so it stays real.
 */
function unreadCounts(s: FolderSession): BoardCounts {
  return {
    ...UNREAD_COUNTS,
    doneSession: s.activity.doneThisSession(),
    fulfilledSession: s.activity.fulfilledThisSession(),
  };
}

/**
 * The ONE path every snapshot takes to the boards. A run is a fresh read (plain SELECT) of the
 * whole board followed by one post to each frame; `createSnapshotPusher` interleaves those runs so
 * two reads can never finish out of order and an older build can never land last — any state
 * written while a run was in flight is guaranteed one follow-up run reading the newest state. This
 * is the plain-SELECT half of the board's reactive variable: every caller — a webview intent, a
 * worker update, a lane transition, a settings write, a LIVE SELECT event — feeds
 * `snapshot.value` in the webview through this one pump, so a fresh read and a live event are
 * indistinguishable downstream.
 */
let preloaded = false;

const { push: queueSnapshotPush } = createSnapshotPusher(async ({ queuedMs }) => {
  try {
    const snap = await timedRead(projectRootDir(), queuedMs, () => buildSnapshot());
    // A read of the folder the board has since switched away from is dropped, not painted: it
    // would cover the picked folder's board, already on screen from its last read, with the old
    // folder's for as long as the picked folder's own read takes (seconds, 2026-09-30).
    if (!mayPaint(snap, projectRootDir())) {
      timeSwitch(snap);
      return;
    }
    postBoard(panel?.webview, snap);
    postBoard(boardView?.webview, snap);
    timeSwitch(snap);
    // Once the opened folder has painted, the other tabs are read behind it, so switching to one
    // paints its board at once (user, 2026-11-03).
    const context = hostContext;
    if (!preloaded && context) {
      preloaded = true;
      void preloadFolders(
        tabs().list().map(t => t.root),
        projectRootDir(),
        root => timedRead(root, 0, () => buildSnapshot(openSession(context, root)), 'preload').then(postFolderBoard),
      );
    }
    // NOT awaited: a stale roster sends the CLIs a probe that can take seconds, and every board
    // intent's ack waits for this run. The refresh queues its own repaint when the roster changed.
    void maybeRefreshModels();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    reportBoardIssue(`snapshot failed: ${message}`);
    const shown = failedBoard(activeSession().lastSnapshot, trackerPendingSnapshot(), message);
    postBoard(panel?.webview, shown);
    postBoard(boardView?.webview, shown);
  }
}, projectRootDir);

/**
 * Logs one board read: wait in the pump, wall time, and host CPU time (user+sys) spent meanwhile.
 * CPU is process-wide, so reads running at once each count the others' work too.
 */
async function timedRead<T>(root: string, queuedMs: number, read: () => Promise<T>, kind = 'board'): Promise<T> {
  const at = Date.now();
  const cpu = process.cpuUsage();
  try {
    return await read();
  } finally {
    const used = process.cpuUsage(cpu);
    log(
      `READ ${kind} ${root}: queued ${queuedMs} ms, built ${Date.now() - at} ms, cpu ${Math.round((used.user + used.system) / 1000)} ms`,
    );
  }
}

/**
 * The folder switch being timed: where to, when the pick arrived, and how many frames of another
 * folder were painted before the picked one's own fresh read landed. That read is when the board
 * stops changing under the user, so it is what "the switch took" means.
 */
let switchTiming: undefined | { root: string; at: number; stale: number };

function timeSwitch(snap: BoardSnapshot): void {
  if (!switchTiming) return;
  if (snap.root !== switchTiming.root) {
    switchTiming.stale += 1;
    return;
  }
  log(
    `SWITCH to ${snap.root}: fresh board after ${Date.now() - switchTiming.at} ms, ${switchTiming.stale} read(s) of another folder finished first`,
  );
  switchTiming = undefined;
}

/** Coalescing window for live pushes: one tracker `step` writes several rows, and the board only
 *  needs the settled result. Short enough to read as instant, long enough to spend one read. */
const LIVE_PUSH_DEBOUNCE_MS = 120;

/** Debounced `queueSnapshotPush`, called from one folder's live-query callback. The lanes hear it
 *  whatever the board shows; the board is repainted only when it is showing this folder. */
/** One cap for research runs across every folder of this host; each run speaks for its folder. */
const researchRoots = new Map<string, { root: string; profile: WorkerAssignment['profile']; model: string }>();
const researchRuns = new ResearchRuns({
  cwd: process.cwd(),
  command: ({ taskId, record }) => {
    const { root, profile, model } = researchRoots.get(`${taskId}/${record.id}`)!;
    return { ...researchCommand(profile, model), cwd: root, readOnlyRoot: root };
  },
  report: (taskId, id, outcome) => {
    const root = researchRoots.get(`${taskId}/${id}`)!.root;
    researchRoots.delete(`${taskId}/${id}`);
    const payload = JSON.stringify({ page: 'research', task: taskId, id, ...outcome });
    log(`research ${id} on ${taskId}: ${'answer' in outcome ? 'answered' : outcome.timedOut ? 'timed out' : 'failed'}`);
    // The tracker refuses a record no longer running (its parent left in-progress): nothing to do.
    void runGuide(['step', payload], { root, timeoutMs: 30_000 }).catch(err => log(`research ${id}: ${String(err)}`));
  },
});

/** Start every research record the task lane's live run has spawned and nobody is running yet. */
async function tendResearch(s: FolderSession): Promise<void> {
  await Promise.all(s.taskRuns.all().map(run => tendResearchOf(s, run)));
}

async function tendResearchOf(s: FolderSession, running: TaskRun): Promise<void> {
  try {
    const db = await connectToRoot(s);
    const [rows] = await db.query<[{ research?: ResearchRecord[] }[]]>('SELECT research FROM type::record($id)', {
      id: running.taskId,
    });
    for (const r of rows?.[0]?.research ?? []) {
      if (r.state !== 'running' || !s.taskRuns.isLive(running)) continue;
      const key = `${running.taskId}/${r.id}`;
      if (!researchRoots.has(key)) {
        researchRoots.set(key, { root: s.root, profile: running.assignment.profile, model: running.assignment.model });
      }
      researchRuns.start(running.taskId, r);
    }
  } catch (err) {
    log(`research: could not read ${running.taskId} — ${err instanceof Error ? err.message : String(err)}`);
  }
}

function scheduleLivePush(s: FolderSession): void {
  // NOT debounced with the repaint. The task lane enforces its claim off its own `task` LIVE
  // subscription (`task-supervisor.ts`); the validate lane has no subscription of its own, so the
  // board watch — which already covers the `task` table — is where it hears that a row it is
  // validating has moved. Asking late means a validator keeps the lane's one slot for as long as
  // the debounce, so the check runs on the event and only the PAINT waits.
  void tendResearch(s);
  void s.validateSupervisor?.enforceClaim();
  clearTimeout(s.livePushTimer);
  s.livePushTimer = setTimeout(() => {
    s.livePushTimer = undefined;
    // THE VALIDATE LANE'S LIVE HALF. It holds no subscription of its own — the board watch already
    // covers `task` — so this is where its backlog SELECT is re-run on a tracker write. Without it
    // the lane heard only about tasks THIS window's task lane finished (`enqueue`), and a row
    // another window moved to `validating` waited for a reload. Debounced with the paint rather
    // than run per row event, unlike the claim check above: one `step` writes several rows and the
    // lane only needs to look once at the settled result.
    s.validateSupervisor?.wake();
    if (!isActive(s)) void refreshTabQuestions(s);
    void onFolderWrite(isActive(s), {
      paint: () => queueSnapshotPush(),
      readBehind: () => timedRead(s.root, 0, () => buildSnapshot(s), 'background').then(postFolderBoard),
    });
  }, LIVE_PUSH_DEBOUNCE_MS);
}

/** Stop one folder's live repaints and kill its live queries. Safe to call twice. */
function stopBoardWatch(s: FolderSession): void {
  clearTimeout(s.livePushTimer);
  s.livePushTimer = undefined;
  s.boardWatch?.dispose();
  s.boardWatch = undefined;
}

/** After a snapshot paints from cached/fallback rosters, refresh once discovery settles if it changed. */
let refreshScheduled = false;
/** Whether a CLI's live roster lists a model — the gate on a default account standing in. */
function rosterOffers(backend: string, model: string): boolean {
  return modelsFor(backend).models.some(m => m.id === model);
}

function maybeRefreshModels(): Promise<void> {
  if (refreshScheduled) return Promise.resolve();
  refreshScheduled = true;
  return ensureModelsDiscovery()
    .then(() => {
      refreshScheduled = false;
      const lastSnapshot = sessions.get(projectRootDir())?.lastSnapshot;
      if (lastSnapshot) {
        // Re-push when any backend's roster changed: its source, its note or its models.
        const profiles = lastSnapshot.dev?.profiles ?? [];
        const backends = new Set(profiles.map(p => p.backend));
        const shown = (c: Pick<ModelChoice, 'models' | 'source' | 'sourceNote'>): string =>
          JSON.stringify([c.source, c.sourceNote, c.models]);
        const previous = new Map(
          (lastSnapshot.dev?.modelChoices ?? []).map(mc => [mc.backend, shown(mc)]),
        );
        const loaded = modelsLoading() !== (lastSnapshot.dev?.modelsLoading ?? false);
        const changed = loaded || [...backends].some(b => shown(modelsFor(b)) !== previous.get(b));
        if (changed) {
          invalidateConfigSection();
          void queueSnapshotPush();
        }
      }
    })
    .catch(() => {
      refreshScheduled = false;
    });
}

function post(webview: undefined | vscode.Webview, msg: HostMessage): void {
  webview?.postMessage(msg);
}

/** The last non-empty selection in a text editor; see `editor-selection.ts`. */
let editorSelection: EditorSelection | null = null;

/** Only documents a worker could open — not the output channel, a terminal, a diff's VCS side. */
const SELECTABLE_SCHEMES = new Set(['file', 'untitled', 'vscode-remote']);

/**
 * Remember what `editor` has selected and tell both boards when that changed. An EMPTY selection
 * in a text editor clears it: the user clicked away from the lines, so they are no longer "the
 * selection". Focus moving to a webview fires nothing, which is what keeps the last one.
 */
function noteEditorSelection(editor: vscode.TextEditor): void {
  if (!SELECTABLE_SCHEMES.has(editor.document.uri.scheme)) return;
  const sel = editor.selection;
  const next: EditorSelection | null = sel.isEmpty
    ? null
    : {
        path: vscode.workspace.asRelativePath(editor.document.uri),
        startLine: sel.start.line + 1,
        // A drag that ends at column 0 of the next line selected nothing on that line.
        endLine:
          sel.end.character === 0 && sel.end.line > sel.start.line
            ? sel.end.line
            : sel.end.line + 1,
        text: editor.document.getText(sel),
      };
  const before = JSON.stringify(selectionView(editorSelection));
  editorSelection = next;
  const view = selectionView(next);
  if (JSON.stringify(view) === before) return;
  post(panel?.webview, { type: 'editorSelection', selection: view });
  post(boardView?.webview, { type: 'editorSelection', selection: view });
}

/**
 * One frame stream PER WEBVIEW, held against the webview object itself so a panel that is closed
 * and reopened is a new reader with a new baseline — never a continuation of the old one's version
 * numbers. A `WeakMap` because the host has no business keeping a disposed webview alive.
 */
const frameSenders = new WeakMap<vscode.Webview, FrameSender>();

function senderFor(webview: vscode.Webview): FrameSender {
  const held = frameSenders.get(webview);
  if (held) return held;
  const made = createFrameSender();
  frameSenders.set(webview, made);
  return made;
}

/**
 * Push the board to one webview as the smallest frame that gets it there: a full snapshot for a
 * reader with no baseline, a patch for one that has it, and NOTHING when the board is unchanged.
 *
 * The ack ordering the optimistic store depends on survives this: `handleIntent` awaits the push
 * before acking, so whatever frame this posted (including none, when the intent changed nothing
 * the board paints) is already queued ahead of the ack.
 */
/**
 * A folder not open, read behind, handed to both boards so a switch to it paints its latest state
 * at once (msg:kl8izlxf9cf3qn1hjyxc). Outside the versioned frame stream: it is never painted.
 */
function postFolderBoard(snapshot: BoardSnapshot): void {
  const frame: HostMessage = { type: 'folderBoard', payload: snapshot };
  post(panel?.webview, frame);
  post(boardView?.webview, frame);
}

function postBoard(webview: undefined | vscode.Webview, snapshot: BoardSnapshot): void {
  if (!webview) return;
  const frame = senderFor(webview).next(snapshot);
  if (!frame) return;
  // RECORDED AT THE DOOR. The board can go blank for two unrelated reasons — a read that came back
  // empty, or a healthy read reaching the reader as a frame that empties its list — and from the
  // outside they look identical. `BOARD` lines cover the first; this covers the second.
  const reader = webview === panel?.webview ? 'panel' : 'view';
  const seen = frameTasks.get(webview) ?? null;
  const { line, tasks } = frameDelta(reader, seen, frame);
  if (tasks !== null) frameTasks.set(webview, tasks);
  if (line) log(line);
  webview.postMessage(frame);
  if (snapshot.tasks.length > 0)
    startupEnd(`first board frame with ${snapshot.tasks.length} tasks posted`);
}

/**
 * The store the board is being answered by, in one token. `mem` is an in-process engine, which is
 * a TEST shape and must never be what a real board reads; anything else names the daemon's port
 * and namespace, which is what distinguishes this project's tracker from another project's that
 * merely shares the legacy `agent` namespace.
 */
function describeStore(root: string): string {
  if (process.env.GUIDE_ENGINE === 'mem') return 'mem (in-process)';
  const open = openedConnection(root);
  if (!open) return 'not opened';
  return `daemon:${open.port}/${open.namespace} for ${open.root}`;
}

/** How many tasks each reader was last SENT, so a frame that changes that count is worth a line. */
const frameTasks = new WeakMap<vscode.Webview, number>();

/** The webview's HTML shell: a Vue SPA mounted into a plain document. */
function webviewHtml(webview: vscode.Webview, context: vscode.ExtensionContext): string {
  const nonce = crypto.randomUUID().replace(/-/g, '');
  const csp = [
    "default-src 'none'",
    `img-src ${webview.cspSource} data:`,
    // `data:` on BOTH, and for one reason: an attachment's bytes reach this document as a `data:`
    // URL (the `attachment` frame), so a video preview is blocked outright without it — exactly as
    // an image preview would be without the `data:` already on `img-src`.
    `media-src ${webview.cspSource} data:`,
    `style-src ${webview.cspSource} 'unsafe-inline'`,
    `font-src ${webview.cspSource}`,
    `script-src 'nonce-${nonce}' ${webview.cspSource}`,
    `connect-src ${webview.cspSource}`,
  ].join('; ');
  const mainJs = webview.asWebviewUri(
    vscode.Uri.joinPath(context.extensionUri, 'dist', 'web', 'main.js'),
  );
  const cssUri = webview.asWebviewUri(
    vscode.Uri.joinPath(context.extensionUri, 'dist', 'web', 'progress-harness.css'),
  );
  const assetsVersion = Date.now().toString(36);
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="Content-Security-Policy" content="${csp}" />
  <title>Progress</title>
  <link rel="stylesheet" href="${cssUri}?v=${assetsVersion}" />
</head>
<body>
  <div id="app"></div>
  <script nonce="${nonce}" src="${mainJs}?v=${assetsVersion}"></script>
</body>
</html>`;
}

export async function deactivate(): Promise<void> {
  stopHeartbeat?.();
  stopHeartbeat = undefined;
  await Promise.all(
    [...sessions.values()].flatMap(s => {
      s.closed = true;
      stopBoardWatch(s);
      stopOwnershipWatch(s);
      return [s.triageSupervisor?.stop(), s.taskSupervisor?.stop(), s.validateSupervisor?.stop()];
    }),
  );
  sessions.clear();
  for (const wake of deferWakes.values()) clearTimeout(wake);
  deferWakes.clear();
  resetActivityHistory();
  resetAgents();
  await stopJudges();
  stopMcpHub();
  disposeGuide();
}

/**
 * ── THE MCP HUB ─────────────────────────────────────────────────────────────────────────────────
 *
 * The `mcp` lane's brokers (`mcp-hub.ts`), owned by this host for its whole life, and the socket
 * workers reach them on. The socket rides to every worker in `GUIDE_MCP_SOCKET` through the env
 * they inherit.
 */
let mcpHub: McpHub | undefined;
let mcpServer: ReturnType<typeof serveRequests> | undefined;

/** The `mcp` chain's steps the hub may use: switched on, on an enabled account that still exists. */
function mcpSteps(): HubStep[] {
  const profiles = loadProfiles();
  const disabled = new Set(loadDisabledProfiles());
  return stepsFor(loadLaneChains(), 'mcp').flatMap(step => {
    const profile = profiles.find(p => p.name === step.profile);
    if (!profile || step.off || disabled.has(step.profile)) return [];
    return [{ profile: step.profile, model: step.model, spec: brokerSpec(profile, step.model) }];
  });
}

function startMcpHub(): void {
  const dir = join(hostStateDir(), 'mcp');
  mkdirSync(dir, { recursive: true });
  const hub = new McpHub({
    steps: mcpSteps,
    heldUntil: (profile, model) => limitHold(profile, model)?.until,
    noteLimit: (profile, model, text) => {
      const limit = detectSessionLimit(text);
      if (!limit) return undefined;
      const found = loadProfiles().find(p => p.name === profile);
      const capsSpanModels = found && backendFor(found).capsSpanModels;
      return noteSessionLimit({ profile, model, limit, capsSpanModels }).until;
    },
    cachePath: join(dir, 'services.json'),
    cwd: dir,
    signedOut: profile => {
      const p = loadProfiles().find(x => x.name === profile);
      return !!p && peekAuth(p)?.state === 'out';
    },
    onSignedOut: profile => {
      const p = loadProfiles().find(x => x.name === profile);
      if (p) authFor(p.backend)?.note(p.configDir ?? '', { state: 'out' });
    },
    onNeedsUser: actions => void tellUserMcpNeeds(actions),
    log,
    onChange: () => {
      invalidateConfigSection();
      void queueSnapshotPush();
      // An account came back or a service connected: tasks waiting on it may go.
      for (const s of sessions.values()) void tendDeferred(s);
    },
  });
  // Short, and per host: a unix socket path is capped at ~104 bytes.
  const sock = join(tmpdir(), `guide-mcp-${process.pid}.sock`);
  const server = serveRequests(sock, req => hub.route(req));
  server.ready.then(
    () => {
      process.env[MCP_SOCKET_ENV] = sock;
      // An account never listed has nothing to show a worker: ask it now, not at the first request.
      if (hub.accounts().some(a => a.services === undefined)) void hub.refresh();
    },
    (err: unknown) =>
      log(`mcp hub: socket failed: ${err instanceof Error ? err.message : String(err)}`),
  );
  mcpHub = hub;
  mcpServer = server;
}

/** When each action was last told to the user: a burst of requests repeats one warning, not many. */
const mcpNeedsTold = new Map<string, number>();
const MCP_NEEDS_RETELL_MS = 10 * 60_000;

/**
 * SOMETHING ONLY THE USER CAN FIX blocks an external service: an account signed out, or a connector
 * that needs signing in. The worker defers its task on it; the user is told what to do, with the
 * button that does it where there is one.
 */
async function tellUserMcpNeeds(actions: string[]): Promise<void> {
  const now = Date.now();
  const fresh = actions.filter(a => now - (mcpNeedsTold.get(a) ?? 0) > MCP_NEEDS_RETELL_MS);
  if (fresh.length === 0) return;
  for (const a of fresh) mcpNeedsTold.set(a, now);
  log(`mcp: needs the user: ${fresh.join('; ')}`);
  // "sign in to account "<profile>"" — the one action this panel can start itself.
  const profiles = loadProfiles();
  const signIn = fresh
    .map(a => /^sign in to account "(.+)"$/.exec(a)?.[1])
    .map(name => profiles.find(p => p.name === name))
    .map(p =>
      p && authFor(p.backend)
        ? discoverAccounts().find(
            a => a.backend === p.backend && (a.configDir ?? '') === (p.configDir ?? ''),
          )
        : undefined,
    )
    .find(a => a !== undefined);
  const signInLabel = signIn ? `Sign in “${signIn.label}”` : undefined;
  const reload = 'Reload MCP list';
  const picked = await vscode.window.showWarningMessage(
    `Progress harness: a task is waiting on an external service. Action needed: ${fresh.join('; ')}. ` +
      'Tasks that need it are deferred until then.',
    ...(signInLabel ? [signInLabel] : []),
    reload,
  );
  if (picked === signInLabel && signIn) await signInAccount(signIn.id);
  else if (picked === reload) await mcpHub?.refresh();
}

const deferWakes = new Map<string, ReturnType<typeof setTimeout>>();

/**
 * DEFERRED TASKS COME BACK BY THEMSELVES. A task waiting on `mcp:<service>` is released once an
 * account can serve it again, and the lanes are woken when the soonest `deferred_until` passes —
 * without this a deferred task would wait for some unrelated nudge to be looked at again.
 */
async function tendDeferred(s: FolderSession): Promise<void> {
  let rows: TaskRecord[];
  let db;
  try {
    db = await connectToRoot(s);
    rows = await listDeferred(db);
  } catch (err) {
    log(`deferred tasks [${s.root}]: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }
  const now = Date.now();
  let released = false;
  let next: number | undefined;
  for (const task of rows) {
    const on = task.deferred_on;
    if (on?.startsWith('mcp:') && mcpHub?.usable(on === 'mcp:*' ? undefined : on.slice(4))) {
      await updateTaskFields(db, task.id, { deferred_on: undefined });
      await appendWorkLog(db, task.id, `[${new Date().toISOString()}] ${on} is available again`);
      released = true;
    } else if (on) continue;
    const until = task.deferred_until ? msOf(task.deferred_until) : undefined;
    if (until !== undefined && until > now) next = Math.min(next ?? until, until);
  }
  const prior = deferWakes.get(s.root);
  if (prior !== undefined) clearTimeout(prior);
  deferWakes.delete(s.root);
  if (next !== undefined) {
    // +1s so the time has passed when the lane re-reads it; capped, since setTimeout overflows.
    const wait = Math.min(next - now + 1_000, 2 ** 31 - 1);
    deferWakes.set(
      s.root,
      setTimeout(() => {
        deferWakes.delete(s.root);
        if (s.closed) return;
        retryLanes(s);
        // The board's deferral badge and order were read before the time passed.
        void queueSnapshotPush();
        void tendDeferred(s);
      }, wait),
    );
  }
  if (released) {
    retryLanes(s);
    void queueSnapshotPush();
  }
}

function stopMcpHub(): void {
  mcpServer?.close();
  mcpHub?.close();
  mcpServer = undefined;
  mcpHub = undefined;
  delete process.env[MCP_SOCKET_ENV];
}

/**
 * ── WHEN A TASK CARRIES A FILE THE LANE CANNOT SEE ──────────────────────────────────────────────
 *
 * USER RULING, 2026-09-22: "if the lane faces the image or file it needs to look at, and it's not
 * capable of doing it, it must fall back to what is capable, for just this piece of work", and
 * "if no visual capability […] make task blocked until user describes what is on image".
 *
 * Checked at the spawn, next to the cap check, and for the same reason: it is a fact about the
 * account that makes the run pointless, and it is cheaper to know than to discover from a worker
 * that stared at a filename. `false` means the lane does NOT spawn — the task is now held on a
 * question only a person can answer.
 */
async function lookedAtAttachments(
  s: FolderSession,
  harness: HarnessContext,
  assignment: WorkerAssignment,
  task: TaskRecord,
): Promise<boolean> {
  const taskId = String(task.id);
  const read = async (): Promise<AttachmentRecord[]> =>
    attachmentsForTask(await connectToRoot(s), task);
  let rows;
  try {
    rows = await read();
  } catch (err) {
    // A tracker that cannot be read is not a reason to hold the task — the lane runs, and the
    // worst case is the same one that existed before any of this: a file nobody described.
    log(
      `vision: could not read the attachments of ${shortTaskId(taskId)} — ${err instanceof Error ? err.message : String(err)}`,
    );
    return true;
  }
  const end = await walkForDescriptions(s, harness, assignment, rows, read, {
    tag: shortTaskId(taskId),
    context: { title: task.title, acceptanceCriteria: task.acs, originating: task.original },
  });
  if (end.kind === 'clear') return true;
  if (end.kind === 'blocked') return holdForDescription(s, end, taskId);
  // RETRY: the look did not happen, and the lane does NOT run in its place. A worker turned loose
  // on a file it cannot read is the single most expensive thing this gate can buy — it reads a
  // listing saying the file was never opened, works around it or stalls, and the judge then pays
  // for a ruling on the result. Skipping costs one dispatch; the next one tries the look again.
  return false;
}

/**
 * ── THE SAME GATE, ONE LANE EARLIER: A CAPTURED MESSAGE NOBODY HAS LOOKED AT ────────────────────
 *
 * The task lane was only ever half the answer. A pasted screenshot arrives on a MESSAGE, and the
 * triage worker is the first model to face it: `attachmentListing` (tracker/step.ts) hands it
 * `not described yet — open it, then record what you saw` for every undescribed file, so a triage
 * lane bound to a blind model is told to do the one thing it cannot do, with no fallback anywhere
 * on that path. Same ruling as the task lane's, same walk, same announcement.
 *
 * A SIGHTED triage lane gets the side-run too (`alwaysDescribe`): an image triage Reads itself
 * stays in its context for every later turn (token audit 9ptvq77m, msg c3xp4jj7). Triage gets the
 * description only.
 *
 * ONE DIFFERENCE, AND IT IS THE BLOCKED CASE. A message has no task to park a question on — that
 * machinery is the tracker's, and it is keyed by task. So when nothing configured can see, triage
 * RUNS: it files the task from the words it has, and the task lane's gate then holds THAT task on
 * the description question, which is the same person answering the same question one step later.
 * Always `true` for that reason — this gate describes, it never stops triage.
 */
async function describedForTriage(
  s: FolderSession,
  harness: HarnessContext,
  assignment: WorkerAssignment,
  message: MessageRecord,
): Promise<boolean> {
  const sid = shortId(message.id);
  const read = async (): Promise<AttachmentRecord[]> =>
    attachmentsForMessage(await connectToRoot(s), message);
  let rows;
  try {
    rows = await read();
  } catch (err) {
    log(
      `vision: could not read the attachments of msg:${sid} — ${err instanceof Error ? err.message : String(err)}`,
    );
    return true;
  }
  const end = await walkForDescriptions(s, harness, assignment, rows, read, {
    context: {
      title: `Triage of a captured message (msg:${sid})`,
      originating: message.text,
    },
    alwaysDescribe: true,
  });
  if (end.kind === 'blocked') {
    const line = `nothing configured can read the ${end.attachments.length === 1 ? 'file' : 'files'} on msg:${sid} — triage runs on its words, and the task it files is held on a description`;
    log(`vision ${line}`);
    s.activity.record({ kind: 'system', text: line });
  }
  return true;
}

/**
 * THE LOOKS ONE MODEL GETS AT ONE FILE before the chain stops buying them.
 *
 * A side-run that dies, goes quiet or comes back having written nothing is the same fact from a
 * spender's point of view: this hop did not produce a description and it cost tokens to find out.
 * Two of those and the hop is written off FOR THAT FILE — not for every file, because "it fell over
 * on a 12MB screenshot" says nothing about the next one.
 */
const VISION_ATTEMPT_CAP = 2;

/** In memory on purpose: it is about the runs THIS window bought, and a reload is a fair reason to
 *  try again. What is worth surviving a reload — a model that says it cannot see — is remembered in
 *  settings instead (`observedIncapable`). */
const visionAttempts = new Map<string, number>();
const attemptKey = (sid: string, profile: string, model: string): string =>
  `${sid}\u0000${profile}\u0000${model}`;

/** True when this hop has already spent its looks on EVERY file in front of it — nothing left for
 *  it to try, so the walk steps over it instead of paying the same run again. */
function visionSpent(profile: string, model: string, sids: string[]): boolean {
  return (
    sids.length > 0 &&
    sids.every(
      sid => (visionAttempts.get(attemptKey(sid, profile, model)) ?? 0) >= VISION_ATTEMPT_CAP,
    )
  );
}

/**
 * FILES A LOOK IS UNDER WAY ON RIGHT NOW — including a look the host has stopped waiting for.
 *
 * The wait is abandoned on silence but the child is not (`VISION_QUIET_MS`), so without this the
 * next dispatch would gate the same undescribed file and spawn a SECOND describer over the first —
 * paying twice for one answer, which is the whole thing this walk was written to stop. Cleared when
 * the child actually exits, whenever that is.
 */
const visionLooking = new Set<string>();

function countVisionLook(sids: string[], profile: string, model: string): void {
  for (const sid of sids) {
    const key = attemptKey(sid, profile, model);
    visionAttempts.set(key, (visionAttempts.get(key) ?? 0) + 1);
  }
}

/** The gate both lanes ask, over the capabilities and the fallback chain as they read right now. */
function visionGateFor(
  assignment: WorkerAssignment,
  rows: AttachmentRecord[],
  alwaysDescribe = false,
): VisionGate {
  const seeable = (profile: Profile, model: string, capability: 'vision') =>
    modelCan({
      capability,
      profile: profile.name,
      model,
      roster: modelsFor(profile.backend).models,
      observed: loadObservedIncapable(),
    });
  const attachments = rows.map(r => ({
    sid: shortId(r.id),
    name: r.name,
    mime: r.mime,
    description: r.description,
  }));
  // The files the walk is actually trying to get described — what "this hop is spent" is measured
  // against. The BOUND lane is never judged on it: spending is about stand-ins, and a lane that can
  // see its own file must still read `clear` however many looks somebody else wasted.
  const unseen = attachments.filter(needsEyes).map(a => a.sid);
  return visionGate({
    assignment,
    attachments,
    capable: seeable,
    alwaysDescribe,
    standIn: () =>
      pickFor({
        role: assignment.role,
        steps: stepsFor(loadLaneChains(), assignment.role),
        profiles: loadProfiles(),
        fallback: activeProfile(),
        offers: rosterOffers,
        disabledProfiles: loadDisabledProfiles(),
        need: 'vision',
        capable: (profile, model) =>
          !visionSpent(profile.name, model, unseen) && seeable(profile, model, 'vision'),
      }).assignment,
  });
}

/** What the files belong to, in the only two shapes that carry them: the task a lane is about to
 *  work, or the message a triage worker is about to read. `tag` is the id the feed marks its lines
 *  with — absent for a message, which has no task row to hang them on yet. */
interface VisionSubject {
  tag?: string;
  context: VisionContext;
  /** Side-run even for a sighted lane — see `visionGate`'s `alwaysDescribe`. */
  alwaysDescribe?: boolean;
}

/**
 * ── THE WALK: LOOK, CHECK THAT SOMETHING WAS WRITTEN, AND ONLY THEN LET THE LANE GO ─────────────
 *
 * Three ways a look can fail to produce a description, and each one used to be paid for again on
 * the very next dispatch:
 *
 *  - the model REFUSES ("I can't see images"). It was remembered, and then the blind lane ran
 *    anyway — a whole worker run over a file nobody had read, plus the judge's ruling on whatever
 *    it did instead. Now the refusal only moves the walk one hop down the chain, which is what the
 *    chain is for.
 *  - the model DESCRIBES IN ITS ANSWER and never calls `guide attachment describe`. The file is
 *    exactly as it was, so the next dispatch gated the same way and bought the same run, forever.
 *    Now the answer is salvaged — it IS the description — and written to the file here.
 *  - the run DIES or goes quiet. Nothing recorded it, so the same wedged model was re-bought on
 *    every dispatch. Now it counts against that hop (`VISION_ATTEMPT_CAP`) and the walk moves on.
 *
 * The walk ends `clear` (everything described), `blocked` (the chain is out of hops, so a person is
 * asked) or `retry` (one hop failed and others remain — the lane does not run, and the next
 * dispatch picks the walk up where it left off).
 */
type VisionEnd = Extract<VisionGate, { kind: 'blocked' | 'clear' }> | { kind: 'retry' };

/** What one look produced, in the only terms the walk decides on. */
type LookOutcome = 'described' | 'failed' | 'refused';

/** A hard stop on the walk itself: a chain that somehow keeps producing hops must not keep
 *  producing spawns. */
const MAX_VISION_HOPS = 8;

async function walkForDescriptions(
  s: FolderSession,
  harness: HarnessContext,
  assignment: WorkerAssignment,
  rows: AttachmentRecord[],
  reread: () => Promise<AttachmentRecord[]>,
  subject: VisionSubject,
): Promise<VisionEnd> {
  let current = rows;
  for (let hop = 0; hop < MAX_VISION_HOPS; hop += 1) {
    const gate = visionGateFor(assignment, current, subject.alwaysDescribe);
    if (gate.kind !== 'side-run') return gate;
    // Somebody is already looking at one of these — possibly a run whose silence the host gave up
    // waiting on. The lane waits for that answer rather than buying a second one.
    if (gate.attachments.some(a => visionLooking.has(a.sid))) return { kind: 'retry' };
    const outcome = await runVisionSideRun(s, harness, gate, assignment, subject);
    if (outcome === 'described') return { kind: 'clear' };
    try {
      current = await reread();
    } catch {
      // The tracker went away mid-walk. Whatever the look wrote is in it; the next dispatch reads
      // the truth rather than this stale copy.
      return { kind: 'retry' };
    }
    // A refusal is DEFINITIVE and already remembered, so the next hop is worth trying in this same
    // pass. A failure is not: it may be a rate limit or a cold CLI, and buying the whole rest of
    // the chain on the strength of one dead spawn is the waste this walk exists to stop.
    if (outcome === 'failed') return { kind: 'retry' };
  }
  return { kind: 'retry' };
}

/** The side-run itself: one sighted model, one look, one description, and the lane resumes on its
 *  own model. Announced — USER RULING, 2026-09-21: no silent fallback. */
async function runVisionSideRun(
  s: FolderSession,
  harness: HarnessContext,
  gate: Extract<VisionGate, { kind: 'side-run' }>,
  bound: WorkerAssignment,
  subject: VisionSubject,
): Promise<LookOutcome> {
  const stand = gate.assignment;
  const onBehalfOf = `${bound.profile.name} (${bound.model})`;
  const sids = gate.attachments.map(a => a.sid);
  const line = visionRunLine({
    profile: stand.profile.name,
    model: stand.model,
    onBehalfOf,
    count: gate.attachments.length,
  });
  log(`vision ${line}`);
  s.activity.record({ kind: 'system', text: line, taskId: subject.tag });
  const prompt = visionRunPrompt({
    context: subject.context,
    attachments: gate.attachments,
    cli: cliInvocation(),
    onBehalfOf,
  });
  let out: string;
  for (const sid of sids) visionLooking.add(sid);
  try {
    out = await visionRunner({
      profile: stand.profile,
      model: stand.model,
      projectRoot: harness.projectRoot,
      guideCliBin: harness.guideCliBin,
      nodeBin: harness.nodeBin,
      // On the child's real exit, not on the host's patience running out: a look left running is
      // still a look, and a second one over the same file would be paying twice for one answer.
      onExit: () => {
        for (const sid of sids) visionLooking.delete(sid);
        void queueSnapshotPush();
      },
    })(prompt);
  } catch (err) {
    const failed = `the look at ${gate.attachments.length} file(s) for ${onBehalfOf} did not finish — ${err instanceof Error ? err.message : String(err)}`;
    log(`vision ${failed}`);
    s.activity.record({ kind: 'system', text: failed, taskId: subject.tag });
    countVisionLook(sids, stand.profile.name, stand.model);
    void queueSnapshotPush();
    return 'failed';
  }
  // A MODEL THAT SAYS IT CANNOT SEE HAS TOLD US A FACT — user ruling, 2026-09-22: "if model says
  // its incapable, remember." This is the only moment it ever says so, and remembering it is what
  // stops the harness buying the same dead run at every dispatch.
  if (detectVisionRefusal(out)) {
    await saveObservedIncapable(
      rememberIncapability(loadObservedIncapable(), {
        profile: stand.profile.name,
        model: stand.model,
        capability: 'vision',
        at: new Date().toISOString(),
        evidence: out.slice(-400).trim(),
      }),
    );
    const said = `${stand.profile.name} (${stand.model}) says it cannot read images either — it will be stepped over from now on`;
    log(`vision ${said}`);
    s.activity.record({ kind: 'system', text: said, taskId: subject.tag });
    void queueSnapshotPush();
    return 'refused';
  }
  const landed = await descriptionsLanded(s, gate, out, stand, subject);
  countVisionLook(landed ? [] : sids, stand.profile.name, stand.model);
  if (landed) {
    const done = visionDoneLine({
      profile: stand.profile.name,
      model: stand.model,
      onBehalfOf,
      count: gate.attachments.length,
      lane: bound.role,
    });
    log(`vision ${done}`);
    s.activity.record({ kind: 'system', text: done, taskId: subject.tag });
  }
  void queueSnapshotPush();
  return landed ? 'described' : 'failed';
}

/**
 * DID ANYTHING ACTUALLY GET WRITTEN — and if the answer is in the run's own words, write it.
 *
 * A describer that transcribed the screenshot into its answer and forgot the command has done all
 * the expensive part of the work. Throwing that away and buying the identical run again is the
 * worst trade in this file, so the answer is salvaged into the file it was about.
 *
 * Only when ONE file was left undescribed: with two, an answer covering both cannot be split
 * without guessing which half belongs to which, and a description filed against the wrong image is
 * worse than a missing one — every later lane reads it as fact.
 */
async function descriptionsLanded(
  s: FolderSession,
  gate: Extract<VisionGate, { kind: 'side-run' }>,
  out: string,
  stand: WorkerAssignment,
  subject: VisionSubject,
): Promise<boolean> {
  let db;
  try {
    db = await connectToRoot(s);
  } catch {
    return false;
  }
  const missing: string[] = [];
  for (const file of gate.attachments) {
    const row = await attachmentBySid(db, file.sid);
    if ((row?.description ?? '').trim() === '') missing.push(file.sid);
  }
  if (missing.length === 0) return true;
  const said = out.trim();
  if (missing.length !== gate.attachments.length || missing.length !== 1 || said.length < 40)
    return false;
  await describeAttachment(db, missing[0], said);
  const salvaged = `${stand.profile.name} (${stand.model}) described att:${missing[0]} in its answer without filing it — recorded from what it said`;
  log(`vision ${salvaged}`);
  s.activity.record({ kind: 'system', text: salvaged, taskId: subject.tag });
  return true;
}

/**
 * Nothing in reach can look: the task goes out of the pool on a question, which is the machinery
 * the tracker already has for "a person has to decide before this moves". The answer is written to
 * the attachment by the host, and a description a person typed is worth exactly as much as one a
 * model wrote — every later lane reads them identically.
 */
async function holdForDescription(
  s: FolderSession,
  gate: Extract<VisionGate, { kind: 'blocked' }>,
  taskId: string,
): Promise<boolean> {
  try {
    await runGuide(
      [
        'step',
        JSON.stringify({
          page: 'question',
          task: taskId,
          ask: gate.ask,
          summary: VISION_HOLD_SUMMARY,
          verify: 'the file has a description every worker can read',
          role: 'task',
          // No index entry describes a file nobody could read; parked, not interposed.
          escalate: true,
        }),
      ],
      { root: s.root, timeoutMs: 30_000 },
    );
    const line = `held ${shortTaskId(taskId)} — no model in use can read its ${gate.attachments.length === 1 ? 'attachment' : 'attachments'}, so it waits on a description`;
    log(`vision ${line}`);
    s.activity.record({ kind: 'system', text: line, taskId: shortTaskId(taskId) });
  } catch (err) {
    log(
      `vision could not hold ${shortTaskId(taskId)} — ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  void queueSnapshotPush();
  return false;
}
