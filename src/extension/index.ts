import { rmSync } from 'node:fs';
import { join } from 'path';
import { RecordId } from 'surrealdb';
import * as vscode from 'vscode';
import type { SilenceReport, SilenceRuling } from './agent-runtime.ts';
import { UNREAD_COUNTS } from '../shared/empty-board.ts';
import {
  type BoardAgent,
  type BoardCounts,
  type BoardOwnership,
  type BoardSnapshot,
  type BoardTask,
  type ChainStepView,
  type DiscoveredAccount,
  type HostMessage,
  LanePhase,
  type LaneState,
  type LaneSupervision,
  type ModelChoice,
  Ownership,
  type Profile,
  type TrackerRootOption,
  type WebviewIntent,
  type WorkerRole,
} from '../shared/protocol.ts';
import {
  attachmentsForMessage,
  attachmentsForTask,
  attachmentBySid,
  captureAttachments,
  cliInvocation,
  describeAttachment,
} from '../tracker/db/attachments.ts';
import {
  shortId,
  type AttachmentRecord,
  type MessageRecord,
  type TaskRecord,
} from '../tracker/db/schema.ts';
import { openedConnection } from '../tracker/db/daemon.ts';
import { findNoteById } from '../tracker/db/notes.ts';
import {
  clearStopRequest,
  createGuideDir,
  guideDirPath,
  hasGuideDir,
  requestStop,
  setGuideDirCreation,
} from '../tracker/db/guide-dir.ts';
import {
  completeTask,
  findQuestionById,
  findTaskByShortId,
  listTasksAwaitingValidation,
  readWorkLogHistory,
} from '../tracker/db/tasks.ts';
import { registerModelEmbedder } from '../tracker/embed-model.ts';
import { exclusiveHold } from '../tracker/exclusive.ts';
import { addedAccountDir } from './accounts.ts';
import {
  activityFeed,
  doneThisSession,
  foldWorkLog,
  noteDoneTotal,
  recordActivity,
  resetActivity,
} from './activity.ts';
import {
  activityHistoryPage,
  HISTORY_PAGE,
  HISTORY_TASK_CAP,
  resetActivityHistory,
} from './activity-history.ts';
import { noteWorkerActivity } from './agent-runtime.ts';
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
import { AuthStatusCache } from './auth-status.ts';
import { boardReadDelta, type BoardReadFacts, frameDelta } from './board-diagnostics.ts';
import { createFrameSender, type FrameSender } from './board-frames.ts';
import {
  type AnsweredNote,
  capturedMessageId,
  captureWords,
  followUpWords,
  taskFromNoteWords,
} from './capture-intent.ts';
import { startClaudeLogin } from './claude-login.ts';
import { cachedFor } from './config-cache.ts';
import { resolveExecutable } from './exec.ts';
import {
  claim as claimFolder,
  hostIsAlive,
  liveWorkersOfHost,
  step as ownershipStep,
  readOwner,
  release as releaseFolder,
  thisWindow,
  writeOwner,
} from './folder-ownership.ts';
import {
  type BoardWatch,
  connectGuide,
  disposeGuide,
  getBoardData,
  GuideError,
  observeGuideConnection,
  runGuide,
  setGuideRuntime,
  watchBoard,
} from './guide.ts';
import { type HarnessContext, type WorkerAssignment, type WorkerResult } from './harness.ts';
import { runWorker } from './harness.ts';
import { intentFailureMessage } from './intent-failure.ts';
import { intentListener } from './intent-listener.ts';
import { appendLogLine, logFilePath, setLogFileRoot } from './log-file.ts';
import {
  detectVisionRefusal,
  forgetIncapability,
  modelCan,
  rememberIncapability,
} from './model-capability.ts';
import { needsEyes, visionGate, VISION_HOLD_SUMMARY, type VisionGate } from './vision-gate.ts';
import { visionRunLine, visionRunPrompt, type VisionContext } from './vision-run.ts';
import { visionRunner } from './vision-runner.ts';
import {
  clearModelRefusals,
  countModelRefusal,
  detectModelRefusal,
  type ModelRefusal,
  modelRefusalAdvice,
  modelRefusalLine,
  REFUSALS_BEFORE_THE_JUDGE,
} from './model-refusal.ts';
import { LEGACY_PAUSED_KEY, PAUSED_AT_ACTIVATION } from './paused-default.ts';
import {
  accountDirName,
  activeProfile,
  ALL_ROLES,
  claudeAccountsRoot,
  createClaudeAccountDir,
  DEFAULT_MODELS,
  deleteProfile,
  discoverAccounts,
  ensureModelsDiscovery,
  loadDisabledProfiles,
  loadLaneChains,
  loadObservedIncapable,
  loadProfiles,
  migrateLaneChainsOnce,
  modelsFor,
  modelsLoading,
  moveLaneStep,
  opencodeCmd,
  removeLaneStep,
  setActiveProfile,
  saveObservedIncapable,
  setLaneStep,
  setProfileEnabled,
  setOpencodeBin,
  useAccount,
} from './profiles.ts';
import { stepsFor } from './lane-chains.ts';
import {
  chainTrace,
  detectSessionLimit,
  limitHold,
  limitHolds,
  limitViews,
  noteSessionLimit,
  pickFor,
  type LimitHold,
  type SessionLimit,
  sessionLimitAdvice,
  sessionLimitLine,
} from './session-limit.ts';
import { probeOpencodeReset } from './opencode-reset.ts';
import {
  classifyJudgeRefusal,
  type JudgeRunError,
  noteJudgeFailed,
  noteJudgeSucceeded,
  rememberedJudgeRefusals,
} from './judge-audit.ts';
import { createSnapshotPusher } from './snapshot-pusher.ts';
import { releaseStrandedTasks } from './stranded-tasks.ts';
import {
  descendantsOf,
  type ExitFacts,
  judgeRunner,
  lockedOutReply,
  ruleOnExit,
  type SplitPart,
  subjectTask,
  superviseSilence,
  type SupervisorVerdict,
  transcriptHints,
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
import {
  aliveClaims,
  INSTANCE_ID,
  listClaims,
  reapForeignWorkers,
  stopAllWorkers,
  stopWorkersFor,
} from './worker-registry.ts';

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

/** The most recently computed snapshot; re-sent on resubscribe so a slow open never shows a blank board. */
let lastSnapshot: BoardSnapshot | undefined;

/** User-visible diagnostics: everything the extension does lands here for debugging failures. */
const output = vscode.window.createOutputChannel('Progress Harness');
function log(...args: unknown[]): void {
  const line = args.map(String).join(' ');
  output.appendLine(line);
  // AND ON DISK. The output channel is gone the moment the window reloads, which is exactly what a
  // user does when the board misbehaves — so the evidence was always destroyed by the first thing
  // anyone tried. `appendLogLine` never throws; see log-file.ts.
  appendLogLine(line);
}

/** The facts of the LAST board read, so the next one can be logged only if it says something new. */
let lastBoardFacts: BoardReadFacts | null = null;

/** Sticky board health message, cleared by the next successful snapshot. Surfaces on the board. */
let stickyError: null | string = null;

/** Surface a host-side failure everywhere: output channel + live `error` frame to each board. */
function reportBoardIssue(message: string): void {
  log(`ERROR ${message}`);
  stickyError = message;
  const frame: { type: 'error'; message: string } = { type: 'error', message };
  post(panel?.webview, frame);
  post(boardView?.webview, frame);
}

/**
 * The user's start/pause switch for automatic spawning.
 *
 * SCOPE: this window's session, and nothing wider. The switch is per extension host, so pausing
 * the harness while reviewing one project cannot stop the lanes in another window working on
 * another project. It is NOT persisted: coming back to a project always opens stopped — see
 * `paused-default.ts` for the user's decision behind that.
 *
 * WHAT PAUSE DOES: it stops the NEXT worker, never the one already running. Pause is
 * `supervisor.stop()`, which detaches the live subscription and clears the recheck timer; a worker
 * subprocess that is mid-run keeps its promise and finishes. Killing it would leave a half-written
 * tree and a task checked out `in_progress` with nobody on it. The Board says so on screen
 * (`lane.finishing`), because a worker row still visible after pressing pause otherwise reads as a
 * button that did nothing.
 *
 * WHAT EVERY WINDOW OPENS AS: paused. Opening the board must not spawn anything — see
 * `paused-default.ts` for the reasoning and for why no choice is remembered.
 */

/** In-memory only, for this session. Paused until proven otherwise: a module that has not run
 *  `activate()` yet must never let a supervisor start. */
let paused = true;

/** True while "Stop workers" is in flight — see `stopWorkersNow`. Repainted into `lane.stopping`. */
let stopping = false;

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

/** What this window is, for the folder it is pointed at. Starts as owner: a window that has not
 *  resolved ownership yet must not paint a blocked board over a folder nobody else has. */
let ownership: BoardOwnership = {
  state: Ownership.owner,
  detail: 'this window is working this folder',
};
let ownershipTimer: ReturnType<typeof setInterval> | undefined;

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
async function turnOwnership(context: vscode.ExtensionContext): Promise<void> {
  let next: BoardOwnership;
  try {
    const decision = ownershipStep(projectRootDir(), thisWindow(), OWNERSHIP_PROBES);
    next = { state: decision.state, detail: decision.detail };
  } catch (err) {
    // An unreadable record is not a reason to block a board: a folder nobody can be proven to own
    // is a folder this window may work. Said out loud once, not every two seconds.
    if (ownership.state !== Ownership.owner) {
      log(`could not read folder ownership: ${err instanceof Error ? err.message : String(err)}`);
    }
    return;
  }
  const changed = next.state !== ownership.state || next.detail !== ownership.detail;
  ownership = next;
  if (next.state !== Ownership.owner && !paused) {
    // Not `applyPaused` twice over: that function repaints and pushes by itself, and it is the one
    // that also writes the tracker's stop sentinel so a guide session on the other side of this
    // folder stops spawning too.
    await applyPaused(context, true);
  }
  if (!changed) return;
  log(`folder ownership: ${next.state} — ${next.detail}`);
  recordActivity({ kind: 'system', text: next.detail });
  await queueSnapshotPush();
}

/** Start the turn, and keep turning. Disposed with the extension. */
function startOwnershipWatch(context: vscode.ExtensionContext): void {
  const turn = (): void => {
    void turnOwnership(context).catch(() => undefined);
  };
  turn();
  ownershipTimer = setInterval(turn, OWNERSHIP_POLL_MS);
  context.subscriptions.push({ dispose: stopOwnershipWatch });
}

function stopOwnershipWatch(): void {
  if (ownershipTimer) clearInterval(ownershipTimer);
  ownershipTimer = undefined;
}

/**
 * "TAKE OVER" — the only control a blocked board carries.
 *
 * It writes a CLAIM and nothing else: the window that holds the folder pauses itself and hands over
 * once its own workers have finished, and this board stays blocked until they have actually exited.
 * Taking it by force would mean either killing another window's worker mid-edit or running beside
 * it, and both are the thing this whole feature exists to stop.
 */
async function takeOverFolder(context: vscode.ExtensionContext): Promise<void> {
  const root = projectRootDir();
  const self = thisWindow();
  writeOwner(root, claimFolder(readOwner(root), self));
  log('asked the window working this folder to hand it over');
  recordActivity({
    kind: 'system',
    text: 'asked the other editor window to hand this folder over — it stops, and this board unblocks once its workers have exited',
  });
  await turnOwnership(context);
  await queueSnapshotPush();
}

/** Apply the switch: stop or restart both supervisors, repaint every board. Not persisted. */
async function applyPaused(_context: vscode.ExtensionContext, next: boolean): Promise<void> {
  // A WINDOW THAT DOES NOT OWN THE FOLDER CANNOT START WORK IN IT. The blocked board offers no
  // Continue control at all, so this is not a path the user can reach — it is the guard for every
  // other caller (a palette command, a future surface, a race between a hand-off and a press).
  if (!next && ownership.state !== Ownership.owner) {
    log(`refused to resume: ${ownership.detail}`);
    return;
  }
  paused = next;
  log(`spawning ${next ? 'paused' : 'resumed'} by the user — for this session only`);
  recordActivity({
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
    if (next) requestStop(projectRootDir());
    else clearStopRequest(projectRootDir());
  } catch (err) {
    log(`could not record the stop request: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (next) {
    // Detach every lane. No call here touches a worker that is already running.
    await triageSupervisor?.stop();
    await taskSupervisor?.stop();
    await validateSupervisor?.stop();
  } else {
    triageSupervisor?.start();
    taskSupervisor?.start();
    validateSupervisor?.start();
    // Resuming is also a "look again": a lane that was waiting out a backoff from before the pause
    // should not sit out the rest of it just because the user's switch went back on.
    triageSupervisor?.retry();
    taskSupervisor?.retry();
    validateSupervisor?.retry();
  }
  await queueSnapshotPush();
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
async function lookAgain(role: WorkerRole): Promise<void> {
  const supervisor =
    role === 'task'
      ? taskSupervisor
      : role === 'triage'
        ? triageSupervisor
        : role === 'validate'
          ? validateSupervisor
          : undefined;
  if (!supervisor) return;
  log(`${role} lane: look again — attempt counts forgotten at your request`);
  recordActivity({
    kind: 'system',
    text: `${role} lane: looked again at your request — the attempt count that held it is forgotten`,
  });
  supervisor.retry();
  await queueSnapshotPush();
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
 *     The tasks those workers were holding are handed back to the pool by the same path that covers
 *     a crashed window — see `stranded-tasks.ts`.
 *  3. WAIT FOR THEM TO ACTUALLY GO, repainting while it waits. `lane.stopping` holds the button
 *     disabled until the process table agrees, because the only honest moment to re-enable it is
 *     when there is nothing left running.
 */
async function stopWorkersNow(context: vscode.ExtensionContext): Promise<void> {
  if (stopping) return;
  stopping = true;
  try {
    await applyPaused(context, true);
    for (const worker of stopAllWorkers()) {
      const line = `stopped the ${worker.role} worker (pid ${worker.pid})${worker.subject ? ` on ${worker.subject}` : ''} — you pressed Stop`;
      log(line);
      recordActivity({ kind: 'system', text: line, taskId: worker.subject });
    }
    await queueSnapshotPush();
    // Poll the process table, not a promise: the workers we just signalled may have been spawned by
    // an earlier host, and this one has nothing to await for those.
    for (let waited = 0; waited < STOP_WAIT_MS; waited += STOP_POLL_MS) {
      if (aliveClaims().length === 0) break;
      await new Promise(resolve => setTimeout(resolve, STOP_POLL_MS));
    }
    const left = aliveClaims();
    if (left.length > 0) {
      // Said out loud rather than escalated: SIGKILL is the one thing this harness will not do.
      const line = `${left.length} worker(s) have not exited yet (pid ${left.map(c => c.pid).join(', ')}) — they were asked to stop and are still finishing; nothing is killed harder than that`;
      log(line);
      recordActivity({ kind: 'system', text: line });
    }
  } finally {
    stopping = false;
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
async function unattendedClaims(): Promise<string[]> {
  const onIt = new Set(
    liveAgents()
      .filter(a => a.alive && a.taskId)
      .map(a => a.taskId),
  );
  const { tasks } = await getBoardData();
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
async function stopOtherSessions(): Promise<void> {
  const held: string[] = [];
  for (const worker of reapForeignWorkers()) {
    if (worker.subject) held.push(worker.subject);
    const line = `stopped the ${worker.role} worker (pid ${worker.pid})${worker.subject ? ` on ${worker.subject}` : ''} — you asked to end the other sessions`;
    log(line);
    recordActivity({ kind: 'system', text: line, taskId: worker.subject });
  }
  try {
    held.push(...(await unattendedClaims()));
    if (held.length > 0) {
      const db = await connectToRoot();
      for (const released of await releaseStrandedTasks(db, held)) {
        const line = `released ${released.id} "${released.title}" back to the pool — no lane here was on it`;
        log(line);
        recordActivity({ kind: 'system', text: line, taskId: released.id });
      }
    }
  } catch (err) {
    log(`could not release the held tasks: ${err instanceof Error ? err.message : String(err)}`);
  }
  await queueSnapshotPush();
}

export function activate(context: vscode.ExtensionContext): void {
  // The root's own log, before anything else: the first lines of a run are the ones that explain a
  // board that never filled, and `buildSnapshot` — which also points it at the picked root — may be
  // seconds away.
  setLogFileRoot(projectRootDir());
  log('activating');
  // Real vectors for anything this host writes or searches — a board capture must embed with the
  // same model a worker does, or it lands a zero vector no similarity search can ever rank.
  // Lazy inside: nothing is loaded until a code path actually embeds.
  registerModelEmbedder();
  log(`log file: ${logFilePath() ?? 'none'}`);
  // THE AGENTS' LIVE QUERY. The board's live subscription covers the tracker tables, and can never
  // fire for a worker starting, changing lane or dying — that state is in-process. This is the
  // matching push side: the registry announces its own change and the repaint follows it, so a
  // lane badge can never sit stale waiting for an unrelated tracker write to repaint it, and no
  // future caller of `applyWorkerUpdate` has to remember to ask. Subscribed before anything can
  // spawn a worker; `deactivate` drops it with `resetAgents`.
  onAgentsChanged(() => {
    void queueSnapshotPush();
  });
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
  strandedSubjects = listClaims()
    .filter(c => c.instance !== INSTANCE_ID && c.subject !== undefined)
    .map(c => c.subject!);
  for (const orphan of reapForeignWorkers()) {
    const line = `stopped an orphaned ${orphan.role} worker (pid ${orphan.pid}) left running by a previous window`;
    log(line);
    recordActivity({ kind: 'system', text: line });
  }
  // BRING THE OLD ROLE BINDINGS AND FALLBACK GRAPH FORWARD, once. `loadLaneChains` already reads
  // them as chains until this write lands, so nothing waits on it — it is here only so the user
  // ends up with a `laneChains` they can see and edit. Both old keys are left where they are.
  void migrateLaneChainsOnce().catch(err => {
    log(`could not write the migrated lane chains: ${String(err)}`);
  });
  chosenRoot = context.workspaceState.get<string>(TRACKER_ROOT_KEY);
  log(
    chosenRoot
      ? `tracker root restored from this workspace: ${chosenRoot}`
      : 'no tracker root picked in this workspace yet — using the workspace folder; pick another on the board',
  );
  // Nothing is read here on purpose: every window opens stopped, so there is no stored preference
  // to honour. Drop a value an earlier build persisted, so no key survives looking like a resume
  // signal that is silently ignored.
  paused = PAUSED_AT_ACTIVATION.paused;
  log(`automatic spawning is ${paused ? 'PAUSED' : 'RUNNING'} — ${PAUSED_AT_ACTIVATION.reason}`);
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
        taskSupervisor?.retry();
        triageSupervisor?.retry();
        validateSupervisor?.retry();
      }),
      vscode.window.registerWebviewViewProvider(
        'progressHarness.board',
        new (class implements vscode.WebviewViewProvider {
          resolveWebviewView(webviewView: vscode.WebviewView): void {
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
          }
        })(),
        { webviewOptions: { retainContextWhenHidden: true } },
      ),
      // Rebuild snapshots when settings change (e.g. profiles/roles edited in Settings UI).
      vscode.workspace.onDidChangeConfiguration(e => {
        if (!e.affectsConfiguration('progressHarness')) return;
        invalidateConfigSection();
        void queueSnapshotPush();
        // A lane that was held because no worker could be started deserves another look the moment
        // the setting behind that is changed — otherwise fixing the profile would need a reload.
        triageSupervisor?.retry();
        taskSupervisor?.retry();
        validateSupervisor?.retry();
      }),
    );
  } catch (err) {
    reportBoardIssue(`activation failed: ${err instanceof Error ? err.message : String(err)}`);
    vscode.window.showErrorMessage(
      `Progress Harness failed to activate: ${err instanceof Error ? err.message : String(err)}`,
    );
    return;
  }

  // Now (and only now) point the tracker bridge at the workspace root; failures here are fatal
  // for DATA but still leave the board open so it can report them.
  try {
    const root = projectRootDir();
    setGuideRuntime(root);
    log(
      `runtime root: ${root} — ${
        hasGuideDir(root)
          ? `tracker at ${guideDirPath(root)}`
          : 'NO tracker in this folder; the board stays empty and nothing is created until you add a task or pick another root'
      }`,
    );
  } catch (err) {
    reportBoardIssue(
      `tracker runtime init failed (root=${projectRootDir()}): ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  // A dropped socket used to be SILENT AND PERMANENT. Measured 2026-09-17 on the user's window:
  // the machine slept, the driver exhausted its five reconnect attempts, and every surface here
  // is event-driven — so the board painted an empty project, all three lanes sat "idle — waiting
  // on the live subscription" with 53 open tasks, and only a window reload brought them back.
  // The runtime now replaces a connection it cannot trust; this is the half that TELLS the lanes,
  // because a LIVE SELECT does not survive the replacement and nobody else would re-take it.
  context.subscriptions.push({
    dispose: observeGuideConnection(event => {
      log(`tracker connection ${event}`);
      if (event !== 'reopened') return;
      triageSupervisor?.retry();
      taskSupervisor?.retry();
      validateSupervisor?.retry();
      void queueSnapshotPush();
    }),
  });

  // Repaint on tracker writes instead of on button presses: a LIVE SELECT over the board's tables
  // pushes a fresh snapshot to every open surface, so a `step` call made anywhere else (another
  // terminal, a worker agent, another window) shows up here on its own. Coalesced, because one
  // tracker write is often several row writes and the board only needs the settled result.
  // A folder with no tracker is subscribed to NOTHING: opening the connection is what used to
  // create `.guide/` there. The subscription attaches the moment a root that has one is picked.
  context.subscriptions.push({ dispose: stopBoardWatch });
  if (rootHasTracker()) {
    try {
      boardWatch = watchBoard(scheduleLivePush);
    } catch (err) {
      reportBoardIssue(
        `live tracker subscription failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  } else {
    log('live tracker subscription skipped — no .guide/ in the current root, nothing to watch');
  }

  // BEFORE ANY LANE. This is what decides whether this window may work this folder at all, and a
  // window that must not work it should never have had a lane attached in the first place. The
  // first turn is synchronous inside `startOwnershipWatch`, so by the time the supervisors below
  // start, `paused` already reflects a folder another window is holding.
  try {
    startOwnershipWatch(context);
  } catch (err) {
    reportBoardIssue(
      `folder ownership watch failed to start: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  // Triage is not a button any more: as soon as an unprocessed message exists (backlog SELECT) or
  // arrives (LIVE SELECT on `message`), one triage worker is spawned for that one message.
  try {
    startTriageSupervisor(context);
  } catch (err) {
    reportBoardIssue(
      `triage supervisor failed to start: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  // Neither is the task lane a button: whenever the tracker has a servable task (backlog SELECT +
  // LIVE SELECT on `task`), exactly one task worker is spawned on that one task.
  try {
    startValidateSupervisor(context);
  } catch (err) {
    reportBoardIssue(
      `validate supervisor failed to start: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  try {
    startTaskSupervisor(context);
  } catch (err) {
    reportBoardIssue(
      `task supervisor failed to start: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  vscode.commands.executeCommand('setContext', 'progressHarness.active', true);
  log('activated');
  queueSnapshotPush().catch((err: unknown) => {
    reportBoardIssue(
      `initial snapshot failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  });
}

function openPanel(context: vscode.ExtensionContext): void {
  const column = vscode.window.activeTextEditor?.viewColumn;
  if (panel) {
    panel.reveal(column);
    return;
  }

  panel = vscode.window.createWebviewPanel(
    'progressHarness.board',
    'Progress Harness',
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
  try {
    await runIntent(context, sender, msg);
    if (msg.id) post(sender, { type: 'intentSettled', id: msg.id });
  } catch (err) {
    const message = intentFailureMessage(err);
    log(`INTENT ${msg.type} failed: ${message}`);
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
  setGuideRuntime(projectRootDir());
  switch (msg.type) {
    case 'acknowledgeNote':
      return acknowledgeNote(msg.noteId).then(queueSnapshotPush);
    case 'addClaudeAccount':
      return addClaudeAccount();
    case 'addTaskContext':
      return addTaskContext(msg.taskId, msg.note).then(queueSnapshotPush);
    case 'boot':
    case 'resubscribe': {
      // A reader asking to (re)start has no usable baseline — either it never had one, or it
      // noticed a missing version and is asking to be put back on solid ground. Either way the
      // answer is a WHOLE board, and the patch stream restarts from it.
      log(`${msg.type}: a reader asked for a whole board`);
      senderFor(sender).reset();
      frameTasks.delete(sender);
      postBoard(sender, lastSnapshot ?? (await boundedSnapshot()));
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
      // Adding a task in a folder with no tracker is the one thing that may create one — and the
      // only one. See `createTrackerForWrite`.
      createTrackerForWrite();
      const receipt = await runGuide(['capture-message', words]);
      // Pasted images go into the tracker's DATABASE, hung on the message the words just became
      // (user ruling q9ia45k). Done here rather than through the CLI because the tracker runs
      // IN-PROCESS: a megabyte of base64 never has to survive an argument list. A failure to store
      // one must not lose the words — the capture already landed — so it is reported and swallowed.
      const pasted = msg.attachments ?? [];
      const capturedId = capturedMessageId(receipt);
      if (pasted.length > 0 && capturedId) {
        try {
          await captureAttachments(
            await connectGuide(),
            new RecordId('message', capturedId),
            pasted,
          );
        } catch (err) {
          void vscode.window.showWarningMessage(
            `Progress Harness: the task was filed, but ${pasted.length} pasted image(s) were not stored — ${String(err)}`,
          );
        }
      }
      attachToRoot(context);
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
    case 'lookAgain':
      return lookAgain(msg.role);
    case 'moveTask':
      return moveTask(msg.taskId, msg.before, msg.after).then(queueSnapshotPush);
    case 'parkAnswer':
      return parkAnswer(msg.taskId, msg.questionId, msg.answer).then(queueSnapshotPush);
    case 'parkTask':
      return parkTask(msg.taskId, msg.id, sender).then(queueSnapshotPush);
    case 'pickOpencode': {
      // Let the user hand us the opencode binary when automatic lookup can't find it.
      const picked = await vscode.window.showOpenDialog({
        canSelectMany: false,
        canSelectFolders: false,
        canSelectFiles: true,
        openLabel: 'Use this binary for opencode',
        title: 'Locate the opencode CLI binary',
        filters: { Executables: ['*'] },
      });
      if (picked?.[0]) {
        await setOpencodeBin(picked[0].fsPath);
        invalidateConfigSection();
        vscode.window.showInformationMessage(
          `progress-harness: opencode set to ${picked[0].fsPath}`,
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
    case 'removeClaudeAccount':
      return removeClaudeAccount(msg.accountId);
    case 'setActiveProfile':
      await setActiveProfile(msg.name);
      invalidateConfigSection();
      return queueSnapshotPush();
    case 'setPaused':
      return applyPaused(context, msg.paused);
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
      await setProfileEnabled(msg.profile, msg.enabled);
      invalidateConfigSection();
      return queueSnapshotPush();
    case 'setTrackerRoot':
      return selectTrackerRoot(context, msg.dir);
    case 'signInAccount':
      return signInAccount(msg.accountId);
    case 'stopOtherSessions':
      return stopOtherSessions();
    case 'stopWorker':
      // Workers are one-shot subprocesses; the gate re-polls, so a stop surfaces as a wait.
      return;
    case 'stopWorkers':
      return stopWorkersNow(context);
    case 'takeOverFolder':
      return takeOverFolder(context);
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
  const row = await attachmentBySid(await connectGuide(), attachmentId);
  if (!row) throw new Error(`no attachment att:${attachmentId} in this tracker`);
  post(sender, { type: 'attachment', id: attachmentId, mime: row.mime, data: row.data });
}

/**
 * WHO IS ACTUALLY SIGNED IN — one probe per account directory, cached (see `auth-status.ts`).
 *
 * Read through `peek` when a snapshot is built (painting must never spawn a process) and refreshed
 * in the background, so the answer arrives in the NEXT frame rather than holding this one up.
 */
const authStatus = new AuthStatusCache({ exe: () => resolveExecutable('claude') ?? 'claude' });

/** The accounts as discovered, each carrying the last probe's answer. */
function accountsWithAuth(): DiscoveredAccount[] {
  return discoverAccounts().map(acc => {
    if (acc.backend !== 'claude') return acc;
    const status = authStatus.peek(acc.claudeConfigDir ?? '');
    return status ? { ...acc, auth: status.state, authWhy: status.why } : acc;
  });
}

/**
 * Ask about every claude account, and repaint only if an ANSWER CHANGED. Called from the snapshot
 * path, so the first frame after the panel opens carries whatever was already known and the next
 * one carries the truth; a probe that says the same thing as last time repaints nothing.
 */
async function refreshAuthStatuses(): Promise<void> {
  const dirs = new Set(
    discoverAccounts()
      .filter(a => a.backend === 'claude')
      .map(a => a.claudeConfigDir ?? ''),
  );
  let moved = false;
  for (const dir of dirs) {
    const before = authStatus.peek(dir)?.state;
    const after = await authStatus.get(dir);
    if (after.state !== before) moved = true;
    // A logged-out account is worth a line in the log the first time it is seen that way: it is
    // the reason every run under it will fail, and the log is where that is looked for afterwards.
    if (after.state === 'out' && before !== 'out') {
      log(
        `the claude account in ${dir || "the CLI's own config"} is signed OUT — workers and judges running as it will answer "Not logged in". Sign it in from the Profiles panel.`,
      );
    }
  }
  // The accounts live in the 5-second config cache, so a changed answer has to drop it or the
  // repaint below paints the same stale row back.
  if (moved) {
    invalidateConfigSection();
    await queueSnapshotPush();
  }
}

/**
 * IS THE ACCOUNT BEHIND THIS LANE SIGNED IN? — asked BEFORE a run is started, because a run under a
 * signed-out account is not a run: the CLI answers `Not logged in · Please run /login` and the lane
 * burns a dispatch, a work-log line and a supervisor ruling on it. Measured 2026-09-21 on a judge:
 * 26 calls in two minutes, every one of them that sentence.
 *
 * Returns the reason to REFUSE, or `undefined` to go ahead. Only a probe that actually says "out"
 * refuses — `unknown` starts the run, because guessing here would stop working lanes dead.
 */
async function signedOutReason(assignment: WorkerAssignment): Promise<string | undefined> {
  if (assignment.profile.backend !== 'claude') return undefined;
  const dir = assignment.profile.claudeConfigDir ?? '';
  const status = await authStatus.get(dir);
  if (status.state !== 'out') return undefined;
  return `the account it runs as (${assignment.profile.name}${dir ? `, ${dir}` : ''}) is signed out of the Claude CLI — sign it in from the Profiles tab`;
}

/**
 * SIGN AN EXISTING ACCOUNT BACK IN. The same browser round trip as adding one, on a directory that
 * is already there — the half that was missing, and the reason a logged-out account could only be
 * fixed in a terminal (or by adding a second account with the same name).
 */
async function signInAccount(accountId: string): Promise<void> {
  const account = discoverAccounts().find(a => a.id === accountId);
  if (!account || account.backend !== 'claude') {
    vscode.window.showWarningMessage(
      `progress-harness: ${accountId} is not a Claude account this panel can sign in.`,
    );
    return;
  }
  const exe = resolveExecutable('claude');
  if (!exe) {
    vscode.window.showErrorMessage(
      'progress-harness: no claude CLI is on PATH, so there is nothing to sign in with.',
    );
    return;
  }
  // WHO ASKED FOR THIS BROWSER. USER REPORT, 2026-09-20: a sign-in page appeared and there was no
  // way to tell whose it was — "I don't even know which profile tries to do it, so i may sign into
  // a wrong one". The panel opens the browser at exactly two places, this one and
  // `addClaudeAccount`, and neither left a trace, so a sign-in the panel did NOT open could not be
  // told apart from one it did. Both now name their account in the log that outlives the window
  // (`log-file.ts`): a browser with no line beside it came from somewhere else.
  log(
    `sign-in requested for the account “${account.label}” (${account.claudeConfigDir || "the CLI's own config"}) — opening the browser`,
  );
  const outcome = await vscode.window.withProgress(
    {
      cancellable: true,
      location: vscode.ProgressLocation.Notification,
      title: `Signing in “${account.label}” — approve it in your browser`,
    },
    async (progress, token) => {
      const run = startClaudeLogin({
        configDir: account.claudeConfigDir ?? '',
        exe,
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
  // Whatever happened, what we knew about this account is now out of date.
  authStatus.refresh(account.claudeConfigDir ?? '');
  invalidateConfigSection();
  await refreshAuthStatuses();
  await queueSnapshotPush();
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
 * ADD A SECOND CLAUDE ACCOUNT — name it, and the browser does the rest.
 *
 * Claude Code holds exactly ONE account per config directory and has no flag to pick another
 * (measured on 2.1.275: `claude --profile foo` answers `error: unknown option '--profile'`). So an
 * extra account is an extra config directory, selected at spawn time with `CLAUDE_CONFIG_DIR`.
 * This makes that directory and then runs the sign-in for it: `claude auth login` opens the user's
 * browser, takes the approval back over its own loopback callback and writes the account into the
 * directory — no terminal, no `/login`, nothing to paste (see `startClaudeLogin`).
 *
 * What the host does NOT do is sign in as anybody. The approval happens in the user's browser as
 * their browser session; this waits for the CLI to exit and then reads one field, the new
 * account's email, back out of the directory so the panel can label the row.
 *
 * The row exists from the moment the directory does, so a sign-in that is abandoned or fails still
 * leaves a usable account-in-waiting rather than nothing — and the notification hands back the
 * sign-in URL to open by hand when the browser never came up.
 */
async function addClaudeAccount(): Promise<void> {
  const typed = await vscode.window.showInputBox({
    title: 'Add a Claude account',
    prompt: `A name for this account's config directory under ${claudeAccountsRoot()}. It becomes the account's key, so keep it short — "work" is the usual one. Your browser opens next to sign it in.`,
    value: 'work',
    validateInput: v =>
      v.trim() === '' ? 'Give the account a name — it is the directory it lives in.' : null,
  });
  if (typed === undefined) return; // dismissed — nothing made, nothing to repaint
  const name = accountDirName(typed);
  const dir = createClaudeAccountDir(typed);
  // The directory exists NOW, so the panel shows its row while the sign-in is still running rather
  // than only after it lands.
  invalidateConfigSection();
  await queueSnapshotPush();

  const exe = resolveExecutable('claude');
  if (!exe) {
    vscode.window.showErrorMessage(
      `progress-harness: made the config directory ${dir}, but no claude CLI is on PATH to sign it in with.`,
    );
    return;
  }

  // The other half of the trace described in `signInAccount`: this launch names its account too.
  log(`sign-in requested for the new Claude account "${name}" (${dir}) — opening the browser`);

  const outcome = await vscode.window.withProgress(
    {
      cancellable: true,
      location: vscode.ProgressLocation.Notification,
      title: `Signing in the Claude account "${name}" — approve it in your browser`,
    },
    async (progress, token) => {
      const run = startClaudeLogin({
        configDir: dir,
        exe,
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

  // Whatever happened, the directory may now carry an account — repaint before saying anything.
  invalidateConfigSection();
  await queueSnapshotPush();

  if (outcome.ok) {
    vscode.window.showInformationMessage(
      `progress-harness: Claude account "${name}" is signed in${outcome.email ? ` as ${outcome.email}` : ''}${outcome.org ? ` (${outcome.org})` : ''}. Workers can run as it now — it is in the Profiles panel.`,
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
 * DELETE AN ADDED CLAUDE ACCOUNT — the profile that runs as it AND the config directory that holds
 * its sign-in, which is the account itself.
 *
 * "Stop using" next to it is the reversible one: it drops the profile and leaves the account
 * signed in, one click from being used again. This is the other half the panel was missing —
 * there was no way to get rid of an account added by mistake, or one signed in as the wrong
 * person, short of deleting a directory by hand.
 *
 * It only ever deletes directories the extension made: the path is DERIVED from the account id by
 * `addedAccountDir`, which answers null for the CLI's own sign-in, for opencode and for any name
 * that could climb out of `~/.claude-accounts`. The confirmation is modal and names the account,
 * because the sign-in inside really is destroyed — signing it back in means the browser again.
 */
async function removeClaudeAccount(accountId: string): Promise<void> {
  const dir = addedAccountDir(claudeAccountsRoot(), accountId);
  if (!dir) {
    vscode.window.showWarningMessage(
      `progress-harness: ${accountId} is not an account this panel added, so it cannot delete it. The CLI's own sign-in is managed with the CLI (claude auth logout).`,
    );
    return;
  }
  const label = discoverAccounts().find(a => a.id === accountId)?.label ?? accountId;
  const confirmed = await vscode.window.showWarningMessage(
    `Delete the Claude account “${label}”?`,
    {
      modal: true,
      detail: `Its config directory ${dir} is removed, which signs that account out on this machine. Any role running as it falls back to the default account. Signing it in again means going through the browser again.`,
    },
    'Delete account',
  );
  if (confirmed !== 'Delete account') return; // dismissed — nothing deleted

  const profile = loadProfiles().find(p => p.claudeConfigDir === dir);
  if (profile) await deleteProfile(profile.name);
  rmSync(dir, { force: true, recursive: true });
  invalidateConfigSection();
  await queueSnapshotPush();
  vscode.window.showInformationMessage(
    `progress-harness: deleted the Claude account “${label}” and its config directory.`,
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
    defaultModel: DEFAULT_MODELS[0],
  });
}

/** Everything a worker needs, resolved from settings. Null when no profile is configured yet. */
function buildHarnessContext(context: vscode.ExtensionContext): HarnessContext | null {
  const projectRoot = projectRootDir();
  setGuideRuntime(projectRoot);
  const cfg = vscode.workspace.getConfiguration('progressHarness');
  const assignments = buildAssignments();
  if (!assignments.task || !assignments.triage) return null;
  return {
    askTool: 'webview question panel',
    assignments,
    guideCliBin: join(context.extensionUri.fsPath, 'dist', 'guide-cli.cjs'),
    nodeBin: process.execPath,
    projectRoot,
    workerIdleMs: cfg.get<number>('workerIdleMs', 600_000),
    // The judge is the VALIDATE lane's profile when there is one — the lane whose whole job is
    // already to read somebody else's run — and the task lane's otherwise. With neither bound
    // there is no judge, and `superviseSilence` falls back to waiting rather than guessing.
    onSilence: report =>
      ruleOnSilence(
        report,
        judgeFor(assignments, {
          lane: report.role,
          taskId: report.role === 'triage' ? undefined : subjectTask(report.steps, report.subject),
        }),
      ),
    onStopped: onSupervisorStop,
    onUpdate: upd => {
      // The worker is talking again (or gone): whatever the supervisor was weighing is over.
      if (upd.lane && upd.state !== 'starting') clearSupervision(upd.lane);
      applyWorkerUpdate(upd);
      // `working` is the same run as `starting` seen a moment later — one line per worker per
      // lifecycle step is a feed; two is noise.
      if (upd.state !== 'working') {
        recordActivity({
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
    },
  };
}

/**
 * ── THE SILENCE SUPERVISOR ──────────────────────────────────────────────────────────────────────
 *
 * What the board shows while a lane's worker is being judged. Per lane, never a lane of its own:
 * "under supervision" is a state of the work that lane is already doing (the user's own ruling,
 * 2026-09-17), so it is painted on that lane's row.
 */
const supervised: {
  task?: LaneSupervision;
  triage?: LaneSupervision;
  validate?: LaneSupervision;
} = {};

/** Context the supervisor has already pushed onto a lane's task this run — so a ruling repeated at
 *  the next look does not write the same note to the task again. */
const supervisorNotes: Partial<Record<WorkerRole, string>> = {};

/** A lane's worker spoke, returned or was stopped: it is not under supervision any more. */
function clearSupervision(lane?: WorkerRole): void {
  if (!lane) return;
  // The lane key is a closed union, and the entries have to LEAVE these records: the board reads
  // `supervised[lane]` for presence, and a key kept with `undefined` still paints the violet pill.
  /* oxlint-disable typescript/no-dynamic-delete -- closed WorkerRole key; presence is the state */
  delete supervised[lane];
  delete supervisorNotes[lane];
  delete supervisedContext[lane];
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
async function ruleOnSilence(
  report: SilenceReport,
  judge: ((prompt: string) => Promise<string>) | undefined,
): Promise<SilenceRuling> {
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
  supervised[lane] = ticket;
  recordActivity({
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
  const taskView = taskId ? await readTaskView(taskId) : undefined;
  if (taskView) supervisedContext[lane] = taskView;
  const transcripts = transcriptHints({
    backend: report.backend,
    cwd: report.cwd,
    startedAt: Date.now() - report.runningMs,
  });

  let verdict: SupervisorVerdict;
  try {
    verdict = await superviseSilence(
      { ...report, descendants: await descendantsOf(report.pid), taskView, transcripts },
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
  if (supervised[lane] !== ticket) {
    log(
      `supervisor [${lane}]: ruling discarded (${verdict.action} — ${verdict.reason}) — that run ended while it was being judged`,
    );
    return { action: 'wait', reason: verdict.reason };
  }
  supervised[lane] = { since, quietMs: report.quietMs, note: verdict.reason, judging: false };
  log(`supervisor [${lane}]: ${verdict.action} — ${verdict.reason}`);
  recordActivity({
    kind: 'lane',
    lane,
    taskId: shortTaskId(taskId),
    text: `${verdict.judged ? 'the supervisor read the run and ruled' : 'the supervisor ruled'}: ${verdict.reason}`,
  });

  // THE ONLY POWER APPLIED TO A LIVE WORKER. `enrich` with `fromUser` is delivered to the agent
  // holding the task mid-run, which is the whole point: a worker that is stuck on something the
  // supervisor can name gets told, exactly as the user would tell it.
  if (verdict.note && taskId && supervisorNotes[lane] !== verdict.note) {
    supervisorNotes[lane] = verdict.note;
    try {
      await runGuide(
        [
          'step',
          JSON.stringify({ page: 'enrich', task: taskId, note: verdict.note, fromUser: true }),
        ],
        { timeoutMs: 30_000 },
      );
      recordActivity({
        kind: 'system',
        taskId: shortTaskId(taskId),
        text: `the supervisor added context to ${shortTaskId(taskId)}: ${verdict.note}`,
      });
    } catch (err) {
      log(
        `supervisor could not add context to ${taskId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  void queueSnapshotPush();
  if (verdict.action === 'wait') {
    return { action: 'wait', reason: verdict.reason, recheckMs: verdict.recheckMs };
  }
  // What the ruling asked for, held until the process is gone — every one of these writes to the
  // task, and writing to a task its worker still holds evicts that worker mid-sentence.
  pendingSplit[lane] = verdict.action === 'split' ? verdict.parts : undefined;
  pendingFreeze[lane] =
    verdict.action === 'stop'
      ? (verdict.question ?? defaultFreeze(verdict.reason, taskView))
      : undefined;
  return { action: 'stop', reason: verdict.reason, release: verdict.action === 'release' };
}

/**
 * THE JUDGE, resolved the same way for both events it rules on: the VALIDATE lane's profile when
 * one is bound — the lane whose whole job is already reading somebody else's run — and the task
 * lane's otherwise. There is no third case in practice: the harness context does not exist at all
 * without a task profile (`buildHarnessContext`), so "no judge" means "no lanes".
 */
function judgeFor(
  assignments: Partial<Record<WorkerRole, WorkerAssignment>>,
  opts?: { lane?: WorkerRole; taskId?: string },
): ((prompt: string) => Promise<string>) | undefined {
  const asg = assignments.validate ?? assignments.task;
  if (!asg) return undefined;
  return async prompt => {
    // A JUDGE WHOSE ACCOUNT IS SIGNED OUT IS NOT ASKED ON THAT ACCOUNT — it is asked on the one the
    // user configured to stand in for it. The walk is the lanes' own (`pickFor`), so a rule written
    // for a lane covers its judge, and a stand-in is announced rather than used quietly.
    //
    // WITHOUT a stand-in this still returns the CLI's own sentence instead of spending a spawn to
    // be told it: the supervisor reads it (`lockedOutReply`) as an account problem and freezes the
    // task on a question the USER can act on, which is the right last resort and is unchanged.
    // A JUDGE WHOSE ACCOUNT IS OUT OF BUDGET IS NOT ASKED EITHER, and that path is untouched: the
    // sentence it returns is one `detectSessionLimit` reads, so the supervisor rules `limited` from
    // the hold already on record and the HOST decides what stands in (`holdAccount`).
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
    const hold = limitHold(asg.profile.name);
    if (hold) return hold.limit.raw;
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
        disabledProfiles: loadDisabledProfiles(),
        signedOut,
        defaultModel: DEFAULT_MODELS[0],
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
        if (choice.why === 'runFailed') throw new Error(choice.reason ?? 'a judge account could not be run, and none of its configured stand-ins could');
        return `Not logged in · Please run /login — ${choice.reason ?? (await signedOutReason(asg))}`;
      }
      if (choice.fellBackFrom) {
        log(`judge: ${choice.reason}`);
        recordActivity({ kind: 'system', text: `the judge is ${choice.reason}` });
      }
      try {
        const ruling = await judgeRunner(choice.assignment.profile, choice.assignment.model, {
          cwd: projectRootDir(),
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
        noteJudgeFailed({
          profile: choice.assignment.profile.name,
          model: choice.assignment.model,
          err: what,
          kind: classifyJudgeRefusal(what),
          ...(detail.exitCode !== undefined ? { exitCode: detail.exitCode } : {}),
          durationMs: detail.durationMs ?? 0,
          lane: opts?.lane,
          taskId: opts?.taskId,
        });
        log(
          `judge: ${choice.assignment.profile.name} (${choice.assignment.model}) could not be run (${what})` +
            ` — retrying the ruling on the configured stand-in`,
        );
        recordActivity({
          kind: 'system',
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

/** Why a lane skipped its spawn, when a cap is the reason — handed to the supervisors so the row
 *  says "capped until 5pm" instead of their generic "no profile bound". Cleared when it spawns. */
const limitSkip: { task?: string; triage?: string; validate?: string } = {};

/** Accounts already put in front of the user this session. The log and the feed carry every cap;
 *  the notification fires once per account, because the cap does not change while it holds. */
const limitsTold = new Set<string>();

/** The one-shot wake at the soonest reset. One timer for every hold: it re-arms itself each time a
 *  cap is recorded or a reset passes, so N capped accounts never mean N timers. */
let limitWake: null | ReturnType<typeof setTimeout> = null;

/**
 * WAKE THE LANES WHEN THE SOONEST ACCOUNT COMES BACK — the "then continue" half of the ruling, and
 * the reason nothing has to be pressed. Without it the lanes would still recover, on the 5-minute
 * unattended recheck, which is up to five minutes of a working account sitting idle.
 */
function scheduleLimitWake(): void {
  if (limitWake !== null) clearTimeout(limitWake);
  limitWake = null;
  const next = limitHolds()[0];
  if (!next) return;
  // +1s so the hold has definitely elapsed by the time `limitHold` is re-read; a wake that fires a
  // millisecond early would skip again and re-arm, which is harmless but pointless.
  limitWake = setTimeout(
    () => {
      limitWake = null;
      const still = limitHolds();
      for (const lane of ALL_ROLES) {
        if (limitSkip[lane] && !still.length) limitSkip[lane] = undefined;
      }
      recordActivity({
        kind: 'system',
        text: still.length
          ? `a session limit has reset; ${still.length} account${still.length > 1 ? 's are' : ' is'} still capped — the lanes are looking again`
          : 'the session limit has reset — the lanes are looking again, with nothing changed about the work',
      });
      triageSupervisor?.retry();
      taskSupervisor?.retry();
      validateSupervisor?.retry();
      void queueSnapshotPush();
      // Another account may still be held, with a later reset: re-arm for it.
      scheduleLimitWake();
    },
    Math.max(1_000, next.until - Date.now() + 1_000),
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
function reportSessionLimit(opts: {
  lane: WorkerRole;
  assignment: WorkerAssignment;
  text: string;
  subject?: string;
  taskId?: string;
}): LimitHold | undefined {
  const limit = detectSessionLimit(opts.text);
  if (!limit) return undefined;
  return holdAccount({ ...opts, limit });
}

/** The half of `reportSessionLimit` that acts, shared with the judge's own cap (`verdict.limited`):
 *  a cap the JUDGE ran into is a cap on that account just the same, and holding it is what stops
 *  the next run from asking the same dead account for a ruling. */
function holdAccount(opts: {
  lane: WorkerRole;
  assignment: WorkerAssignment;
  limit: SessionLimit;
  subject?: string;
  taskId?: string;
}): LimitHold {
  const profile = opts.assignment.profile.name;
  const hold = noteSessionLimit({ profile, model: opts.assignment.model, limit: opts.limit });
  // What would run in its place, if the user has said one may — resolved here so the log, the feed
  // and the row all name the same stand-in the next spawn will actually pick.
  const stand = pickFor({
    role: opts.lane,
    steps: stepsFor(loadLaneChains(), opts.lane),
    profiles: loadProfiles(),
    disabledProfiles: loadDisabledProfiles(),
    defaultModel: DEFAULT_MODELS[0],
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
  log(`session limit [${opts.lane}] ${line}`);
  recordActivity({
    // `system`, not `worker`: no worker did this and no worker is being described. The harness is
    // stating a fact about an account.
    kind: 'system',
    lane: opts.lane,
    taskId: shortTaskId(opts.taskId),
    text: line,
  });
  // EVERY lane bound to this account, not just the one that found out. That is the whole point of
  // holding the account: the other two would otherwise spawn into the same wall within seconds.
  const assignments = buildAssignments();
  for (const lane of ALL_ROLES) {
    if (assignments[lane]?.profile.name !== profile) continue;
    limitSkip[lane] = stand.assignment ? undefined : (stand.reason ?? line);
    laneReasons[lane] = limitSkip[lane];
  }
  if (!limitsTold.has(profile)) {
    limitsTold.add(profile);
    void vscode.window
      .showWarningMessage(sessionLimitAdvice(hold, fallbackTo), 'Open the panel')
      .then(picked => {
        if (picked) void vscode.commands.executeCommand('progress-harness.openPanel');
      });
  }
  scheduleLimitWake();
  void queueSnapshotPush();
  void timeOpencodeCap(opts.assignment, opts.limit);
  return hold;
}

/**
 * OPENCODE NAMES NO RESET, SO THE GATEWAY IS ASKED FOR ONE — see `opencode-reset.ts` for the wire
 * capture. Runs AFTER the hold is taken and changes only its clock: a cap the CLI stated is a cap
 * whether or not anyone can time it, so every failure here is silent and leaves the 15-minute
 * re-ask in place. Only for opencode, and only when the CLI gave no instant of its own — claude
 * prints its reset in the sentence itself, and a measured header must not overwrite it.
 */
async function timeOpencodeCap(assignment: WorkerAssignment, limit: SessionLimit): Promise<void> {
  if (assignment.profile.backend !== 'opencode') return;
  if (limit.resetsAt !== undefined) return;
  const resetsAt = await probeOpencodeReset({ model: assignment.model });
  if (resetsAt === undefined) return;
  const profile = assignment.profile.name;
  // Nothing may be resurrected: if the hold has already gone (the reset passed, or the user cleared
  // it), re-noting the cap here would hold an account nobody has seen fail since.
  if (!limitHold(profile, assignment.model)) return;
  const hold = noteSessionLimit({
    profile,
    model: assignment.model,
    // The label is what the ROW prints beside the live countdown, so it says where the time came
    // from rather than restating a number that is already ticking two words to its left.
    limit: { ...limit, resetsAt, resetLabel: "when opencode's gateway says it retries" },
  });
  log(
    `session limit [${profile}] opencode gave no reset time, its gateway did: ` +
      `retry-after puts ${assignment.model} back at ${new Date(hold.until).toISOString()}`,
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
 * Claude only, because that is the only backend whose sign-in state this harness can hold. An
 * opencode run that prints an auth error still reaches the judge, exactly as it did before.
 */
function reportSignedOut(opts: {
  lane: WorkerRole;
  assignment: WorkerAssignment;
  text: string;
  subject?: string;
  taskId?: string;
}): boolean {
  if (opts.assignment.profile.backend !== 'claude') return false;
  const refusal = lockedOutReply(opts.text);
  if (!refusal) return false;
  const profile = opts.assignment.profile.name;
  const dir = opts.assignment.profile.claudeConfigDir ?? '';
  authStatus.note(dir, { state: 'out' });
  invalidateConfigSection();
  const line =
    `the ${opts.lane} lane's account ${profile} is signed out — it answered "${refusal}"` +
    `${opts.subject ? ` on ${shortTaskId(opts.subject)}` : ''}, so nothing about the ` +
    `${opts.subject ? 'task' : 'work'} is in question; the lane looks again for a configured ` +
    'fallback account, and asks for a sign-in when there is none';
  log(`signed out [${opts.lane}] ${line}`);
  // `system`, not `worker`: no worker did this, and none is being described.
  recordActivity({ kind: 'system', lane: opts.lane, taskId: shortTaskId(opts.taskId), text: line });
  // EVERY lane on that account, not just the one that found out — the same reason the cap holds the
  // whole profile: the other two would spawn into the same refusal within seconds.
  const assignments = buildAssignments();
  for (const lane of ALL_ROLES) {
    if (assignments[lane]?.profile.name === profile) laneReasons[lane] = line;
  }
  // LOOK AGAIN AT ONCE, which is the "retry the same task under the fallback" half: the next pass
  // through `runnableFor` either picks the stand-in or stops with a sentence saying there is none.
  triageSupervisor?.retry();
  taskSupervisor?.retry();
  validateSupervisor?.retry();
  void queueSnapshotPush();
  return true;
}

/**
 * WHICH CLAUDE ACCOUNTS ARE SIGNED OUT RIGHT NOW, as a predicate `pickFor` can ask of any profile
 * in a chain. Every claude profile is probed in one round rather than one at a time, because the
 * walk may reach any of them and the probes share a 60-second cache (`auth-status.ts`).
 *
 * ONLY A PROBE THAT SAYS "out" COUNTS. `unknown` — a CLI that could not be run, an answer this
 * harness will not guess at — leaves the profile in the chain, exactly as `signedOutReason` leaves
 * a lane running: the one thing worse than a dead spawn is stepping over a working account.
 */
async function signedOutSet(profiles: Profile[]): Promise<(profile: Profile) => boolean> {
  const out = new Set<string>();
  await Promise.all(
    profiles
      .filter(p => p.backend === 'claude')
      .map(async p => {
        if ((await authStatus.get(p.claudeConfigDir ?? '')).state === 'out') out.add(p.name);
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
  lane: WorkerRole,
  assignment: WorkerAssignment,
): Promise<undefined | WorkerAssignment> {
  const profiles = loadProfiles();
  const choice = pickFor({
    role: lane,
    steps: stepsFor(loadLaneChains(), lane),
    profiles,
    disabledProfiles: loadDisabledProfiles(),
    signedOut: await signedOutSet(profiles),
    defaultModel: DEFAULT_MODELS[0],
  });
  // Nothing happened: the bound pair can serve. The common case, and it says nothing at all.
  //
  // READ OFF `why`, NOT OFF `hold`. A cap is not the only thing that moves an assignment — a bound
  // profile the user has SWITCHED OFF is stepped over with no hold anywhere, and keying off `hold`
  // made that hop silent (against the 2026-09-21 no-silent-fallback ruling) and, when the chain ran
  // out, returned `undefined` with `limitSkip[lane]` cleared, so the lane stopped without a word on
  // its row. `why` is the flag for "the bound pair could not serve", whatever the reason was.
  if (!choice.why) {
    limitSkip[lane] = undefined;
    return choice.assignment;
  }
  const what = choice.why === 'cap' ? 'session limit' : 'fallback';
  if (!choice.assignment) {
    limitSkip[lane] = choice.reason;
    laneReasons[lane] = choice.reason;
    log(`${what} [${lane}] ${choice.reason}`);
    return undefined;
  }
  limitSkip[lane] = undefined;
  // ONE LINE PER STAND-IN RUN, not one per cap: which account is being spent, on whose behalf, and
  // that the user configured it. This is the sentence that keeps a fallback from being silent.
  const line = `the ${lane} lane is running ${choice.assignment.profile.name} (${choice.assignment.model}) instead of ${choice.fellBackFrom} — ${choice.reason}`;
  log(`${what} [${lane}] ${line}`);
  recordActivity({ kind: 'lane', lane, text: line });
  return choice.assignment;
}

/**
 * Consecutive runs that ended with NOTHING, per lane and subject. Reset the moment a run on that
 * subject does work, so it counts a back-to-back loop and not a long task worked in sessions.
 *
 * It exists for the judge, not for the lane: nothing here is a budget and nothing is ever
 * abandoned for exceeding it. The judge is simply told which run this is, because "hand it back
 * and try again" is a fair ruling on the first pass and an admission of a loop on the fifth.
 */
const exitStreak = new Map<string, number>();

/** That subject moved: whatever streak it had is over. */
function clearExitStreak(lane: WorkerRole, subject: string): void {
  exitStreak.delete(`${lane}:${subject}`);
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
function stoppedByUser(lane: WorkerRole, subject: string): boolean {
  if (!paused) return false;
  const line = `${lane}: the run on ${shortTaskId(subject)} came back with nothing AFTER you stopped the lanes — nothing is judged and nothing is written on the task`;
  log(line);
  recordActivity({ kind: 'lane', lane, taskId: shortTaskId(subject), text: line });
  return true;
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
function reportModelRefusal(opts: {
  lane: WorkerRole;
  assignment: WorkerAssignment;
  result: WorkerResult;
  subject?: string;
  taskId?: string;
}):
  | undefined
  | { refusal: ModelRefusal; judge: boolean; facts: NonNullable<ExitFacts['refused']> } {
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
  recordActivity({
    // `system` is the feed's word for "the harness itself, not a worker" — which is exactly whose
    // statement this is: no worker ran.
    kind: 'system',
    lane: opts.lane,
    taskId: shortTaskId(opts.taskId),
    text: line,
  });
  laneReasons[opts.lane] = `the ${opts.lane} lane's model (${model}) refused the brief — ${
    refusal.category ?? 'blocked by the provider'
  }; nothing was retried on another model`;
  const key = `${opts.lane}:${model}:${refusal.category ?? 'unknown'}`;
  if (!refusalsTold.has(key)) {
    refusalsTold.add(key);
    void vscode.window
      .showWarningMessage(modelRefusalAdvice({ lane: opts.lane, model, refusal }), 'Open the panel')
      .then(picked => {
        if (picked) void vscode.commands.executeCommand('progress-harness.openPanel');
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
async function ruleOnStalledExit(opts: {
  lane: WorkerRole;
  /** What the run was dispatched for: a task id, or a message id for triage. */
  subject: string;
  /** The task to act on, absent for a triage run (it holds a message, which has no context to
   *  enrich, nothing to split and nothing to freeze). */
  taskId?: string;
  result: WorkerResult;
  backend: Profile['backend'];
  judge?: (prompt: string) => Promise<string>;
  /** WHOSE ACCOUNT the judge runs on — so a cap the JUDGE hit is held against the right profile.
   *  It is usually not this lane's: the judge is the validate binding when there is one. */
  judgeAssignment?: WorkerAssignment;
  /** The state the tracker must still be in for the ruling to apply — the task lane holds
   *  `in_progress`, the validate lane `validating`. */
  held: 'in_progress' | 'validating';
  /** Set only when the runs were REFUSED rather than fruitless, and only once retrying has stopped
   *  working — see `reportModelRefusal` and `ExitFacts['refused']`. */
  refused?: NonNullable<ExitFacts['refused']>;
}): Promise<'retry' | 'wait'> {
  const { lane, result, taskId } = opts;
  const key = `${lane}:${opts.subject}`;
  const attempt = (exitStreak.get(key) ?? 0) + 1;
  exitStreak.set(key, attempt);
  recordActivity({
    kind: 'lane',
    lane,
    taskId: shortTaskId(taskId),
    // The refused case says what really happened: "the worker returned having done nothing" is a
    // sentence about a worker that ran, and no worker ran.
    text: opts.refused
      ? `the ${lane} lane's requests have been refused by the provider ${opts.refused.streak} times in a row on this subject — the supervisor is being asked to rule on it`
      : `the ${lane} worker returned having done nothing${attempt > 1 ? ` (${attempt} in a row)` : ''} — the supervisor is reading the run to decide what the next one gets`,
  });
  void queueSnapshotPush();

  // UNDER SUPERVISION, AND SAID SO. Asking the judge takes as long as it takes (up to seven
  // minutes), and until 2026-09-21 the board painted the lane exactly as it had been painted while
  // the worker ran: a green dot over a process that had already exited. The lane is between runs
  // and somebody is reading the last one — that is its own thing, and the row now carries it.
  supervised[lane] = {
    since: new Date().toISOString(),
    quietMs: 0,
    ended: true,
    judging: true,
    note: `the ${lane} worker came back having done nothing — reading the run to decide what the next one gets`,
  };
  void queueSnapshotPush();

  const taskView = taskId ? await readTaskView(taskId) : undefined;
  if (taskView) supervisedContext[lane] = taskView;
  const verdict = await ruleOnExit(
    {
      role: lane,
      footprint: result.footprint,
      steps: result.steps,
      stdoutTail: result.stdoutTail,
      runningMs: result.durationMs,
      attempt,
      backend: opts.backend,
      cwd: projectRootDir(),
      taskView,
      transcripts: transcriptHints({
        backend: opts.backend,
        cwd: projectRootDir(),
        startedAt: Date.now() - result.durationMs,
      }),
      refused: opts.refused,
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
      holdAccount({
        lane,
        assignment: opts.judgeAssignment,
        limit: verdict.limited,
        subject: opts.subject,
        taskId,
      });
    }
    recordActivity({
      kind: 'lane',
      lane,
      taskId: shortTaskId(taskId),
      text: verdict.reason,
    });
    clearSupervision(lane);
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
    recordActivity({
      kind: 'lane',
      lane,
      taskId: shortTaskId(taskId),
      text: verdict.reason,
    });
    clearSupervision(lane);
    void queueSnapshotPush();
    return 'wait';
  }
  // The ruling is in; what is left is applying it, which is this host's own work and not a wait.
  if (supervised[lane]?.ended)
    supervised[lane] = { ...supervised[lane], judging: false, note: verdict.reason };
  recordActivity({
    kind: 'lane',
    lane,
    taskId: shortTaskId(taskId),
    text: `${verdict.judged ? 'the supervisor read the run and ruled' : 'the supervisor ruled'}: ${verdict.reason}`,
  });

  // THE HANDOFF. Written before anything else, so it is on the task whatever happens to it next —
  // a released task carries it to the next worker, a split carries it to the parts, a frozen one
  // carries it to the user reading the question. This is the whole reason the judge is asked here.
  if (verdict.note && taskId) {
    try {
      await runGuide(
        [
          'step',
          JSON.stringify({ page: 'enrich', task: taskId, note: verdict.note, fromUser: true }),
        ],
        { timeoutMs: 30_000 },
      );
      recordActivity({
        kind: 'system',
        taskId: shortTaskId(taskId),
        text: `the supervisor left the next worker a handoff on ${shortTaskId(taskId)}: ${verdict.note}`,
      });
    } catch (err) {
      log(
        `supervisor could not add context to ${taskId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  void queueSnapshotPush();
  // BELT AND BRACES. `ruleOnExit` does not return `wait` any more — an unreadable judge is asked
  // again and then ruled on by the harness itself (user, 2026-09-21: "this must be impossible") —
  // so this is unreachable by construction and kept only so that a future verdict this host does
  // not understand degrades into a re-look rather than into a silent no-op.
  if (verdict.action === 'wait') {
    clearSupervision(lane);
    return 'wait';
  }

  pendingSplit[lane] = verdict.action === 'split' ? verdict.parts : undefined;
  pendingFreeze[lane] =
    verdict.action === 'stop'
      ? (verdict.question ?? defaultFreeze(verdict.reason, taskView))
      : undefined;
  // The same applier the silence half uses once its worker is gone — and this worker is gone by
  // construction, which is what this whole path is about.
  await onSupervisorStop(
    {
      lane,
      taskId,
      reason: verdict.reason,
      release: verdict.action === 'release',
    },
    opts.held,
  );
  clearSupervision(lane);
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
async function readTaskView(taskId: string): Promise<string | undefined> {
  try {
    const out = await runGuide(['step', JSON.stringify({ page: 'work', task: taskId })], {
      timeoutMs: 30_000,
    });
    return out.trim() || undefined;
  } catch (err) {
    log(`supervisor could not read ${taskId}: ${err instanceof Error ? err.message : String(err)}`);
    return undefined;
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
  taskId: string,
  held: 'in_progress' | 'validating' = 'in_progress',
): Promise<boolean> {
  try {
    const db = await connectToRoot();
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

/** The subtasks a stopped run's task is decomposed into, per lane, from the ruling that stopped it. */
const pendingSplit: Partial<Record<WorkerRole, SplitPart[] | undefined>> = {};

/** The tracker's page for the task each supervised lane is on, kept for the question a freeze
 *  writes — see `readTaskView`. */
const supervisedContext: Partial<Record<WorkerRole, string>> = {};

/** The question a stopped task is frozen with, per lane, from the ruling that stopped it. */
const pendingFreeze: Partial<
  Record<WorkerRole, { ask: string; summary?: string; verify?: string }>
> = {};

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
 * `release` hands the task straight back to the pool, so a lane picks it up again within seconds.
 * That is right only for a silence a judge could name as a one-off, and it is the judge's call
 * alone: every other stop FREEZES the task with a parked question instead, which takes it out of
 * the pool until the user answers. A task whose worker went silent is a task the next worker walks
 * into the same way, and a lane quietly retrying it forever is the failure mode that hides.
 */
async function onSupervisorStop(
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
  const freeze = pendingFreeze[stop.lane];
  const parts = pendingSplit[stop.lane];
  const view = supervisedContext[stop.lane];
  /* oxlint-disable typescript/no-dynamic-delete -- closed WorkerRole key; presence is the state */
  delete pendingFreeze[stop.lane];
  delete pendingSplit[stop.lane];
  /* oxlint-enable typescript/no-dynamic-delete */
  clearSupervision(stop.lane);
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
  if (!(await stillHeld(stop.taskId, held))) {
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
    if (await applySplit(stop.taskId, parts, stop.reason)) {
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
      const db = await connectToRoot();
      for (const released of await releaseStrandedTasks(db, [stop.taskId])) {
        const line = `released ${released.id} back to the pool — the supervisor judged the silence a one-off, so the next worker starts clean`;
        log(line);
        recordActivity({ kind: 'system', text: line, taskId: released.id });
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
    await runGuide(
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
        }),
      ],
      { timeoutMs: 30_000 },
    );
    const line = `parked a question on ${shortTaskId(stop.taskId)} — it is out of the pool until you answer, so nothing retries the run that was stopped`;
    log(line);
    recordActivity({ kind: 'system', text: line, taskId: shortTaskId(stop.taskId) });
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
    log(`supervisor could not park a question on ${stop.taskId}: ${detail}`);
  }
  void queueSnapshotPush();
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
async function applySplit(taskId: string, parts: SplitPart[], reason: string): Promise<boolean> {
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
      { timeoutMs: 60_000 },
    );
    // The tracker prints a ✓ line per successful split and re-prompts instead when it wants more
    // (an unassigned note handle, a part without a verify). A re-prompt is a refusal.
    if (!out.includes('✓ split')) {
      log(`supervisor: the tracker did not take the split of ${taskId} — ${clampLine(out, 200)}`);
      return false;
    }
    const line = `split ${shortTaskId(taskId)} into ${parts.length} subtask(s) — ${reason}. The parts are in the pool; nothing is waiting on you.`;
    log(line);
    recordActivity({ kind: 'system', text: line, taskId: shortTaskId(taskId) });
    return true;
  } catch (err) {
    log(
      `supervisor could not split ${taskId}: ${err instanceof Error ? err.message : String(err)}`,
    );
    return false;
  }
}

/**
 * The triage supervisor: one worker per unprocessed message, one at a time, spawned because a
 * message is waiting rather than because a button was pressed. The backlog comes from a SELECT and
 * new arrivals from a LIVE SELECT — see `triage-supervisor.ts`. Started at activation unless the
 * user's start/pause switch is off, and toggled by it thereafter (see `applyPaused`).
 */
/**
 * Why each lane is NOT WORKING, in the supervisor's own words — the same string its `onState`
 * logged. Kept so the board can say what is actually going on instead of guessing; replaced on
 * every transition and dropped the moment a worker starts. Widened past `held` on 2026-09-21: a
 * lane painting "watching for work" over four open tasks has a reason, and it has to give it.
 */
const laneReasons: { task?: string; triage?: string; validate?: string } = {};

let triageSupervisor: TriageSupervisor | undefined;

function startTriageSupervisor(context: vscode.ExtensionContext): void {
  triageSupervisor = createTriageSupervisor({
    connect: connectToRoot,
    spawn: async message => {
      const harness = buildHarnessContext(context);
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
      const runnable = await runnableFor('triage', triage);
      if (!runnable) return TriageSpawn.skipped;
      // AND A FILE THE TRIAGE MODEL CANNOT SEE IS LOOKED AT FIRST — the task lane's twin, one lane
      // earlier, because a pasted screenshot is faced HERE before any task exists to carry it.
      await describedForTriage(harness, runnable, message);
      // ONE worker, ONE message, awaited to completion: the supervisor spawns the next only after
      // this promise settles, which is what makes "one triage worker at a time" true.
      const triaged = await runWorker(harness, runnable, {
        role: 'triage',
        messageId: String(message.id),
      });
      // BEFORE THE REFUSAL READ AND BEFORE ANY RULING. A capped account returns the same empty
      // footprint as a lazy run, and everything downstream of here would then be a statement about
      // the MESSAGE. Nothing is counted and nobody is asked: the account is held until its reset
      // and the lane is woken then.
      if (
        reportSessionLimit({
          lane: 'triage',
          assignment: runnable,
          text: triaged.stdoutTail,
          subject: String(message.id),
        })
      ) {
        return TriageSpawn.skipped;
      }
      // AND AN EXPIRED TOKEN, read in the same breath and for the same reason: the run died on the
      // account, not on the message, and the lane looks again for a configured stand-in.
      if (
        reportSignedOut({
          lane: 'triage',
          assignment: runnable,
          text: triaged.stdoutTail,
          subject: String(message.id),
        })
      ) {
        return TriageSpawn.skipped;
      }
      // This lane has no judge to protect from the event — it re-serves an unprocessed message by
      // itself — so reporting IS the whole fix here: without it a refused triage run is invisible,
      // and the board only shows the same message coming back unprocessed again and again.
      //
      // The streak is counted and said out loud all the same, and the `judge` flag is deliberately
      // ignored: a triage run holds a MESSAGE, and there is no task to freeze, no note to leave and
      // no question to park on it. The user's notification is what this lane has, and it fires on
      // the first refusal.
      reportModelRefusal({
        lane: 'triage',
        assignment: runnable,
        result: triaged,
        subject: String(message.id),
      });
      return TriageSpawn.worked;
    },
    // The lane's own `skipped` wording is a guess about configuration; when the host knows the
    // real reason (an account out of budget until a stated time) it answers instead.
    skipReason: () => limitSkip.triage,
    onState: (state, detail) => {
      // A CAP OUTRANKS THE LANE'S OWN DETAIL on the row. The lane says "held, looking again in 5m",
      // which is true and useless; the cap says which account, until when, and whether a stand-in
      // is running. Both are logged; the row carries the one a person can act on.
      laneReasons.triage = state === 'working' ? undefined : (limitSkip.triage ?? detail);
      log(`triage supervisor: ${state} — ${detail}`);
      // `idle` is the lane saying "nothing to do", which is the one transition nobody watches a
      // feed for; every other one is a real event in the run.
      if (state !== 'idle') recordActivity({ kind: 'lane', lane: 'triage', text: detail });
      void queueSnapshotPush();
    },
  });
  // Not started when the user's switch is off: the object must exist either way so resuming is a
  // `start()` and not a re-activation.
  if (!paused) triageSupervisor.start();
}

/**
 * The task supervisor: one worker per servable task, one at a time, spawned because work is ready
 * rather than because a button was pressed. "Servable" is resume-first (`activeTask`, so an
 * interrupted `in_progress` task is picked back up with its accumulated `work_log`) then the
 * tracker's own `nextLeaf` walk — see `task-supervisor.ts`. Started at activation unless the user's
 * start/pause switch is off, and toggled by it — together with its triage twin — thereafter (see
 * `applyPaused`).
 */
let taskSupervisor: TaskSupervisor | undefined;

function startTaskSupervisor(context: vscode.ExtensionContext): void {
  taskSupervisor = createTaskSupervisor({
    connect: connectToRoot,
    // The half of the isolation story that lives out here: while a check that cannot run in a copy
    // holds the real tree, this lane starts nobody new into it (tracker/exclusive.ts).
    exclusiveHold: () => exclusiveHold(projectRootDir()),
    // THE MACHINE, NOT THIS WINDOW. A second editor window on the same folder correctly leaves this
    // one's workers alone at activation — and then serves the very task one of them is running,
    // because `in_progress` is a display of a hold and not a lock. The registry is the only store
    // that knows a process is on it, so the dispatch path is given it.
    liveWorkers: () => aliveClaims(),
    spawn: async task => {
      const harness = buildHarnessContext(context);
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
      const runnable = await runnableFor('task', assignment);
      if (!runnable) return TaskSpawn.skipped;
      // AND A FILE NOBODY HAS LOOKED AT IS LOOKED AT FIRST — by a model that can, or by the person,
      // who is asked. `false` means the task is now held on that question and nothing spawns.
      if (!(await lookedAtAttachments(harness, runnable, task))) return TaskSpawn.skipped;
      // ONE worker, ONE task, awaited to completion: the supervisor spawns the next only after
      // this promise settles, which is what makes "one task worker at a time" true.
      const worked = await runWorker(harness, runnable, {
        role: 'task',
        taskId,
        resume: task.state === 'in_progress',
      });
      // THE CAP IS READ FIRST — before the footprint is even interpreted. This is the line whose
      // absence cost six tasks four fruitless attempts and a parked question each on 2026-09-21:
      // the account was out of budget and every read below this point would have been a diagnosis
      // of the task. `skipped`, so the lane holds instead of going round — the reset wakes it.
      if (
        reportSessionLimit({
          lane: 'task',
          assignment: runnable,
          text: worked.stdoutTail,
          subject: taskId,
          taskId,
        })
      ) {
        return TaskSpawn.skipped;
      }
      // AND THE EXPIRED-TOKEN TWIN, read here for the same reason the cap is: below this line every
      // reading of an empty run becomes a diagnosis of the TASK, and this run never got a turn.
      // `skipped` hands the task straight back, and the look-again picks the fallback account.
      if (
        reportSignedOut({
          lane: 'task',
          assignment: runnable,
          text: worked.stdoutTail,
          subject: taskId,
          taskId,
        })
      ) {
        return TaskSpawn.skipped;
      }
      // ONLY A FINISHED UNIT OF WORK IS HANDED OVER. This used to enqueue on EVERY return, on the
      // strength of the worker having called `start` — so a worker that resumed, logged a next
      // step and quit sent its still-in-progress task to a validator, which then had to notice the
      // row was not `validating` and drop it. Measured on task:tmmhvmhc5ply524j9wp2: 30 handovers,
      // 30 drops, and for one window a validator and a task worker painted on the same task.
      // The worker's own step calls say whether it ended anything; nothing else has to guess.
      if (worked.footprint !== 'ended') {
        const outcome = spawnFor(worked.footprint);
        // `changed`: it did real work and stopped mid-task. Nothing to judge — the next dispatch
        // continues from where it got to, which is the ordinary shape of a long task.
        if (outcome === TaskSpawn.worked) {
          clearExitStreak('task', taskId);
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
        if (stoppedByUser('task', taskId)) return TaskSpawn.skipped;
        const refused = reportModelRefusal({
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
        const ruled = await ruleOnStalledExit({
          lane: 'task',
          subject: taskId,
          taskId: worked.workedTaskId ?? taskId,
          result: worked,
          backend: runnable.profile.backend,
          judge: judgeFor(harness.assignments, { lane: 'task', taskId: worked.workedTaskId ?? taskId }),
          judgeAssignment: harness.assignments.validate ?? harness.assignments.task,
          held: 'in_progress',
          refused: refused?.facts,
        });
        return ruled === 'retry' ? TaskSpawn.stalled : TaskSpawn.deferred;
      }
      clearExitStreak('task', taskId);
      // HANDED OFF, NOT AWAITED. The validate pass used to run inside this promise, which meant
      // the next servable task could not start until the previous task's validation had returned —
      // two agents that touch different tasks, serialized for no reason. It is now its own lane
      // (`validate-supervisor.ts`): this returns immediately and the task lane takes the next task
      // while the validate lane checks the one just finished.
      const finished = worked.workedTaskId ?? taskId;
      recordActivity({
        kind: 'lane',
        lane: 'validate',
        taskId: shortTaskId(finished),
        text: 'handed over to the validate lane — the task lane goes straight on to the next task',
      });
      validateSupervisor?.enqueue(finished);
      return TaskSpawn.worked;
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
      // and it answers to the validate lane's own claim, not to this one.
      stopWorkersFor(String(task.id), 'task');
    },
    // The lane's own `skipped` wording is a guess about configuration; when the host knows the
    // real reason (an account out of budget until a stated time) it answers instead.
    skipReason: () => limitSkip.task,
    onState: (state, detail) => {
      // A CAP OUTRANKS THE LANE'S OWN DETAIL on the row. The lane says "held, looking again in 5m",
      // which is true and useless; the cap says which account, until when, and whether a stand-in
      // is running. Both are logged; the row carries the one a person can act on.
      laneReasons.task = state === 'working' ? undefined : (limitSkip.task ?? detail);
      log(`task supervisor: ${state} — ${detail}`);
      // `idle` is the lane saying "nothing to do", which is the one transition nobody watches a
      // feed for; every other one is a real event in the run.
      if (state !== 'idle') recordActivity({ kind: 'lane', lane: 'task', text: detail });
      void queueSnapshotPush();
    },
  });
  // See the triage twin: created always, started only when the user's switch is on.
  if (!paused) taskSupervisor.start();
}

/**
 * The validate supervisor: one worker per finished task, one at a time. Its backlog is a SELECT on
 * the tracker — the tasks sitting in `validating`, the state a task lands in when its own worker
 * calls it finished and leaves until a validator has re-checked it. The task lane's handoff is a
 * wake, not the source of work, so a pending validation survives a reload (see
 * `validate-supervisor.ts`).
 */
let validateSupervisor: undefined | ValidateSupervisor;

function startValidateSupervisor(context: vscode.ExtensionContext): void {
  validateSupervisor = createValidateSupervisor({
    // The same window the task lane respects: no validator is started into an unisolated check.
    exclusiveHold: () => exclusiveHold(projectRootDir()),
    spawn: async taskId => {
      const harness = buildHarnessContext(context);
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
      const runnable = await runnableFor('validate', validate);
      if (!runnable) return ValidateSpawn.skipped;
      // #2: A VERDICT ABOUT NOTHING IS NOT A VALIDATION. A task whose own worker reported it
      // finished with no progress logged and no check filed carries nothing for a validator to
      // READ — the completion is the only evidence, and a validator over it files nothing back
      // (MEASURED 2026-09-23: a validate session that used 0 tokens in 1 turn and added exactly
      // that). The row is sitting in `validating` with empty hands, so the answer is to land it
      // done and drop the id — one DB write instead of a model run.
      if (await taskCarriesNoEvidenceToRecheck(taskId)) {
        const label = shortTaskId(taskId) ?? taskId;
        log(`validate: ${label} — no work done and no checks claimed, landed done without a validator`);
        recordActivity({
          kind: 'lane',
          lane: 'validate',
          taskId: label,
          text: 'nothing to re-check — no work logged, no checks claimed: landed done without a validator',
        });
        return ValidateSpawn.unneeded;
      }
      // ONE worker, ONE task, awaited to completion: this lane spawns the next only after this
      // promise settles. It does NOT hold up the task lane, which is the point of the split.
      const ran = await runWorker(harness, runnable, { role: 'validate', taskId });
      // Before the footprint is read, as in the task lane: a validator that hit a cap checked
      // nothing, and "the validator filed no answer" would be a claim about this task.
      if (
        reportSessionLimit({
          lane: 'validate',
          assignment: runnable,
          text: ran.stdoutTail,
          subject: taskId,
          taskId,
        })
      ) {
        return ValidateSpawn.skipped;
      }
      // AND THE EXPIRED-TOKEN TWIN: a validator whose account is signed out checked nothing, and
      // "the validator filed no answer" would be a claim about this task.
      if (
        reportSignedOut({
          lane: 'validate',
          assignment: runnable,
          text: ran.stdoutTail,
          subject: taskId,
          taskId,
        })
      ) {
        return ValidateSpawn.skipped;
      }
      // THE SAME READING AS THE TASK LANE. A validator that ended the run or moved the task filed
      // an answer; one that only read the file and exited filed nothing, and re-running it on the
      // same evidence is the loop. That exit goes to the judge, which writes the next validator a
      // handoff, splits the task, or freezes it with a question.
      if (ran.footprint !== 'ended' && spawnFor(ran.footprint) !== TaskSpawn.worked) {
        // Same reading as the task lane: a refused request is not a validator that shirked, so it
        // never reaches the judge and never becomes a reject or a question about the task — until
        // the same subject has been refused `REFUSALS_BEFORE_THE_JUDGE` times in a row, which is a
        // fact about the lane and goes to the judge with the refusals named.
        if (stoppedByUser('validate', taskId)) return ValidateSpawn.skipped;
        const refused = reportModelRefusal({
          lane: 'validate',
          assignment: runnable,
          result: ran,
          subject: taskId,
          taskId,
        });
        if (refused && !refused.judge) return ValidateSpawn.stalled;
        const ruled = await ruleOnStalledExit({
          lane: 'validate',
          subject: taskId,
          taskId,
          result: ran,
          backend: runnable.profile.backend,
          judge: judgeFor(harness.assignments, { lane: 'validate', taskId }),
          judgeAssignment: harness.assignments.validate ?? harness.assignments.task,
          held: 'validating',
          refused: refused?.facts,
        });
        return ruled === 'retry' ? ValidateSpawn.stalled : ValidateSpawn.deferred;
      }
      clearExitStreak('validate', taskId);
      return ValidateSpawn.worked;
    },
    // The lane's own `skipped` wording is a guess about configuration; when the host knows the
    // real reason (an account out of budget until a stated time) it answers instead.
    skipReason: () => limitSkip.validate,
    onState: (state, detail) => {
      // A CAP OUTRANKS THE LANE'S OWN DETAIL on the row. The lane says "held, looking again in 5m",
      // which is true and useless; the cap says which account, until when, and whether a stand-in
      // is running. Both are logged; the row carries the one a person can act on.
      laneReasons.validate = state === 'working' ? undefined : (limitSkip.validate ?? detail);
      log(`validate supervisor: ${state} — ${detail}`);
      // `idle` is the lane saying "nothing to do", which is the one transition nobody watches a
      // feed for; every other one is a real event in the run.
      if (state !== 'idle') recordActivity({ kind: 'lane', lane: 'validate', text: detail });
      void queueSnapshotPush();
    },
    backlog: async () => {
      const db = await connectGuide();
      // `String(t.id)` — the SAME spelling the task lane enqueues (`String(task.id)`), so the
      // handoff and the query cannot produce two entries for one task.
      return (await listTasksAwaitingValidation(db)).map(t => String(t.id));
    },
    // What the row says RIGHT NOW — read before a validator is spawned (an id queued while the row
    // was `validating` may have been sent back and re-picked-up since) and again by `enforceClaim`
    // while one runs. `gone` for a deleted row: there is no task left to validate either way, so it
    // drops the id and stops the validator just the same.
    taskState: async taskId => {
      const db = await connectGuide();
      return (await findTaskByShortId(db, taskId))?.state ?? 'gone';
    },
    // The row left `validating`, so the verdict is in and the validator has nothing left to check —
    // SIGTERM its group (`stopWorkersFor`, never a kill). Same shape as the task lane's, and just
    // as silent, for the same ruling: the verdict is the event, not the process ending after it.
    stopWorker: taskId => {
      // Scoped to THIS lane's role — the task worker on the same id is not this lane's to stop.
      stopWorkersFor(taskId, 'validate');
    },
  });
  // See the twins: created always, started only when the user's switch is on.
  if (!paused) validateSupervisor.start();
}

async function parkAnswer(taskId: string, questionId: string, answer: string): Promise<void> {
  // ASKED BEFORE IT IS ANSWERED, because answering closes the question this has to recognise.
  const held = await isVisionHold(questionId);
  const payload = JSON.stringify({
    page: 'answer',
    task: taskId,
    question: questionId,
    answer,
  });
  await runGuide(['step', payload], { timeoutMs: 30_000 });
  if (held) await describeFromAnswer(taskId, answer);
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
async function taskCarriesNoEvidenceToRecheck(taskId: string): Promise<boolean> {
  try {
    const db = await connectGuide();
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
async function isVisionHold(questionId: string): Promise<boolean> {
  try {
    const db = await connectToRoot();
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
async function describeFromAnswer(taskId: string, answer: string): Promise<void> {
  const words = answer.trim();
  if (words === '') return;
  try {
    const db = await connectToRoot();
    const task = await findTaskByShortId(db, shortTaskId(taskId) ?? taskId);
    if (!task) return;
    const rows = await attachmentsForTask(db, task);
    for (const row of rows) {
      if (!row.mime.startsWith('image/')) continue;
      if ((row.description ?? '').trim() !== '') continue;
      await describeAttachment(db, shortId(row.id), words);
      const line = `${row.name} is described in your words now — every worker on this task reads that instead of the file`;
      log(`vision ${line}`);
      recordActivity({ kind: 'system', text: line, taskId: shortTaskId(taskId) });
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
 */
async function addTaskContext(taskId: string, note: string): Promise<void> {
  const payload = JSON.stringify({ page: 'enrich', task: taskId, note, fromUser: true });
  await runGuide(['step', payload], { timeoutMs: 30_000 });
  recordActivity({
    kind: 'system',
    text: `you added context to ${shortTaskId(taskId)}: ${note}`,
    taskId: shortTaskId(taskId),
  });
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
async function moveTask(taskId: string, before?: string, after?: string): Promise<void> {
  const payload = JSON.stringify({
    page: 'prioritize',
    task: taskId,
    ...(before ? { before } : {}),
    ...(after ? { after } : {}),
    why: 'placed here from the dashboard by the user',
  });
  await runGuide(['step', payload], { timeoutMs: 30_000 });
  const where = before ? `above ${before}` : after ? `below ${after}` : 'at the end';
  recordActivity({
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
      'Nothing is deleted — its work log and history are kept, and an agent can reopen it with ' +
      `{"page":"state","task":"${shortTaskId(taskId) ?? taskId}","to":"open"}.`,
    'Discard task',
  );
  if (!confirmed) return; // dismissed — the task is untouched

  const payload = JSON.stringify({ page: 'state', task: taskId, to: 'archive' });
  await runGuide(['step', payload], { timeoutMs: 30_000 });
  recordActivity({
    kind: 'system',
    text: `you discarded ${shortTaskId(taskId) ?? taskId}: ${taskLabel(taskId)}`,
    taskId: shortTaskId(taskId),
  });
}

/** The task's name for a confirmation dialog and an activity line — the first of summary/ask that
 *  is actually written (`??` would keep an empty string, which is a dialog asking about “”). */
function taskLabel(taskId: string): string {
  const task = lastSnapshot?.tasks.find(t => t.id === taskId);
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
 * question cannot be finished, a parent cannot be finished over standing subtasks — and travel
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
      'task records it that way. A finished task is never given to a worker again.',
    'Mark done',
  );
  if (!confirmed) return;
  // The user said yes — tell the webview BEFORE the write so its paint of the move comes up while
  // the `step` call is still in flight, then the repaint and the ack land on top of it in order.
  if (intentId && sender) post(sender, { type: 'confirmed', id: intentId });
  const payload = JSON.stringify({ page: 'state', task: taskId, to: 'done', fromUser: true });
  await runGuide(['step', payload], { timeoutMs: 30_000 });
  recordActivity({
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
  recordActivity({
    kind: 'system',
    text: `you parked ${shortTaskId(taskId) ?? taskId}`,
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
  recordActivity({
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
  await runGuide(['capture-message', words]);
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
  await runGuide(['capture-message', words]);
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
 * THE TRACKER ROOT IS A CHOICE — persisted per workspace, like the pause switch.
 *
 * `workspaceState`, not `globalState`: which folder's board you are looking at belongs to the
 * window you picked it in. Two windows on two checkouts must not fight over one value.
 */
const TRACKER_ROOT_KEY = 'progressHarness.trackerRoot';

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
 * The shared tracker connection for whatever root is current — the single `connect` both lanes
 * use, so a switch reaches them without either supervisor knowing roots exist.
 *
 * A root with no `.guide/` REJECTS rather than connects. Connecting is what created the folder, so
 * "connect and see" is not available here; the supervisors already treat a failed connect as "not
 * up yet" and retry on their own tick, which is exactly right for a root the user may be about to
 * put a task into.
 */
function connectToRoot(): ReturnType<typeof connectGuide> {
  const root = projectRootDir();
  if (!hasGuideDir(root))
    return Promise.reject(
      new Error(
        `no tracker in ${root} — nothing to attach to (add a task here, or pick a root that has one)`,
      ),
    );
  setGuideRuntime(root);
  return connectGuide();
}

/** The picker's list, enumerated from the current folder each snapshot so a folder created or
 *  removed on disk shows up without a reload. Never throws: a failed scan offers the current
 *  folder alone rather than losing the board. */
function trackerRoots(): TrackerRootOption[] {
  const root = projectRootDir();
  try {
    return enumerateRoots(root, fsScanIo(hasGuideDir));
  } catch (err) {
    log(`root scan failed under ${root}: ${err instanceof Error ? err.message : String(err)}`);
    return [
      {
        dir: root,
        kind: 'current',
        distance: 0,
        hasTracker: hasGuideDir(root),
        label: root,
        rel: '.',
      },
    ];
  }
}

/**
 * Point the board at another folder: persist the pick, tear the old connection down, and re-attach
 * against the new one. Every consumer reads the root back through `projectRootDir()`, so this one
 * assignment is what re-points the tracker — `setGuideRuntime` disposes the previous runtime and
 * the supervisors pick the new connection up on their next attach.
 */
async function selectTrackerRoot(context: vscode.ExtensionContext, dir: string): Promise<void> {
  const previous = projectRootDir();
  const relation = relationOf(previous, dir);
  // LET THE OLD FOLDER GO, so a window blocked out of it is not blocked out by a board that has
  // walked away. `release` refuses while this window still has a worker running there, which is
  // the honest answer: our host is alive and our worker is still writing into that folder.
  if (previous !== dir && releaseFolder(previous, thisWindow())) {
    log(`released ${previous} — this window is no longer working it`);
  }
  chosenRoot = dir;
  await context.workspaceState.update(TRACKER_ROOT_KEY, dir);
  // Detach everything bound to the OLD root first: a live query and a supervisor left attached
  // there would keep repainting this board from the folder the user just navigated away from.
  stopBoardWatch();
  await triageSupervisor?.stop();
  await taskSupervisor?.stop();
  // The validate queue is NOT carried across roots: its ids name tasks in the tracker being left.
  await validateSupervisor?.stop();
  setGuideRuntime(dir);
  log(
    `tracker root switched to ${dir} (${relation ?? 'unrelated'} of ${previous}) — ` +
      (hasGuideDir(dir)
        ? `tracker at ${guideDirPath(dir)}`
        : 'no tracker here yet; the board stays empty until you add a task'),
  );
  lastSnapshot = undefined;
  // The feed is per project: lines about tasks in the folder just left would read as this folder's
  // history, and their task links would point at ids this tracker does not hold.
  resetActivity();
  // The read-through history cache is per project too, for the same reason and with the same links.
  resetActivityHistory();
  recordActivity({ kind: 'system', text: `board switched to ${dir}` });
  // Decide the NEW folder before the lanes attach to it — the same ordering as activation.
  await turnOwnership(context);
  attachToRoot(context);
  await queueSnapshotPush();
}

/** (Re)attach the live subscription and the two lanes to whatever root is current. A folder with
 *  no tracker gets neither: there is nothing to subscribe to, and opening one would create it. */
function attachToRoot(_context: vscode.ExtensionContext): void {
  if (!rootHasTracker()) return;
  void releaseStrandedHolds();
  try {
    // One subscription at a time: re-attaching over a live one would orphan its live query. An
    // EXISTING watch is told to look again instead: it holds no timer, so a watch created against
    // a root whose tracker was not up yet would otherwise never attach (see `watchBoard`).
    if (boardWatch) boardWatch.retry();
    else boardWatch = watchBoard(scheduleLivePush);
  } catch (err) {
    reportBoardIssue(
      `live tracker subscription failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!paused) {
    triageSupervisor?.start();
    taskSupervisor?.start();
    validateSupervisor?.start();
  }
}

/**
 * Tasks the previous host's workers were holding when they died (or were just reaped) go back to
 * the pool — `in_progress` is a claim by a running process, and those processes are gone. Done on
 * attach rather than in `activate`, because it needs a tracker connection and activation runs
 * before the root is known to have one. Once only: the list is taken, not read.
 */
async function releaseStrandedHolds(): Promise<void> {
  if (strandedSubjects.length === 0) return;
  const subjects = strandedSubjects;
  strandedSubjects = [];
  try {
    const db = await connectToRoot();
    for (const released of await releaseStrandedTasks(db, subjects)) {
      const line = `released ${released.id} "${released.title}" back to the pool — the worker holding it is gone`;
      log(line);
      recordActivity({ kind: 'system', text: line, taskId: released.id });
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
function createTrackerForWrite(): void {
  const root = projectRootDir();
  if (hasGuideDir(root)) return;
  const dir = createGuideDir(root);
  log(`created a new tracker at ${dir} — asked for by adding a task in this folder`);
  vscode.window.showInformationMessage(
    `Progress Harness: started a new tracker in ${root} (${dir}) — your first task goes here.`,
  );
  // Re-point the bridge at the folder that now has a tracker; the runtime built before it existed
  // was never connected (the board was empty by design).
  setGuideRuntime(root);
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
  const assignments = buildAssignments();
  const profiles = loadProfiles();
  // Discover which models each in-use backend (claude/opencode CLI) offers, so the dashboard can
  // pick per-role models from reality instead of asking users to type ids they may not know.
  // paint the cached/fallback roster immediately, then refresh once discovery settles.
  const modelChoices: ModelChoice[] = [];
  for (const backend of new Set(profiles.map(p => p.backend))) {
    modelChoices.push({ backend, ...modelsFor(backend) });
  }
  return {
    roots: trackerRoots(),
    rootHasTracker: hasGuideDir(projectRootDir()),
    dev: {
      guideCmd: 'in-process tracker',
      model: assignments.task?.model ?? DEFAULT_MODELS[0],
      profiles,
      laneChains: loadLaneChains(),
      disabledProfiles: loadDisabledProfiles(),
      observedIncapable: loadObservedIncapable(),
      activeProfile: activeProfile(),
      accounts: accountsWithAuth(),
      opencodeAvailable: opencodeCmd() !== null,
      opencodePath: opencodeCmd(),
      validateEnabled: !!assignments.validate,
      watchEnabled: vscode.workspace
        .getConfiguration('progressHarness')
        .get<boolean>('watchEnabled', false),
      modelChoices,
      modelsLoading: modelsLoading(),
    },
  };
}

/** Five seconds: long enough that a lane writing rows several times a second stops paying for a
 *  config+disk pass on each one, short enough that a `.guide/` folder made by another process —
 *  which fires no event here — still turns up in the picker while the reader is looking at it. */
const CONFIG_TTL_MS = 5_000;
const configSection = cachedFor(CONFIG_TTL_MS, readConfigSection);

/** Re-read the settings half on the next snapshot. Called wherever the host CHANGES it. */
export function invalidateConfigSection(): void {
  configSection.invalidate();
}

/** Build the full dashboard snapshot by querying the vendored tracker in-process. */
async function buildSnapshot(): Promise<BoardSnapshot> {
  const root = projectRootDir();
  setGuideRuntime(root);
  setLogFileRoot(root);
  const projectDir = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? null;
  // Who is signed in is asked in the background, never awaited: this frame paints what is already
  // known (`peek`), and the probe repaints only if it learned something new. The cache holds an
  // answer for a minute, so a board repainting several times a second spawns nothing.
  void refreshAuthStatuses();
  // Settings, accounts and the root scan come from the config cache: none of them can be changed
  // by a tracker write, and re-reading them on every work-log line was synchronous disk work on
  // the extension host thread several times a second (see `config-cache.ts`).
  const config = configSection.read(root);
  const { roots, dev } = config;
  const hasTracker = config.rootHasTracker;
  // A root with no tracker is NOT read: `getBoardData` connects, and connecting is what used to
  // mint `.guide/` in whatever folder the panel happened to open on. An empty board with the
  // picker on it is the honest answer — and the counts are empty by default, as asked.
  const {
    counts,
    tasks,
    questions,
    notes,
    workLogs,
    liveLane,
    nextTask,
    error: boardError,
  } = hasTracker
    ? await getBoardData()
    : {
        counts: null,
        tasks: [],
        questions: [],
        notes: [],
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
  for (const line of foldWorkLog(workLogs, undefined, harnessHeldTasks())) {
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
    connection: describeStore(),
    error: boardError ?? null,
    tasks: tasks.length,
    questions: questions.length,
    remaining: counts?.remaining ?? null,
    done: counts?.done ?? null,
  };
  const delta = boardReadDelta(lastBoardFacts, facts);
  if (delta) log(delta);
  lastBoardFacts = facts;
  if (counts?.done !== undefined) noteDoneTotal(counts.done);
  if (counts !== null && !boardError) stickyError = null;
  else if (boardError) stickyError = boardError;
  const snapshot: BoardSnapshot = {
    connected: counts !== null,
    projectDir,
    root,
    rootHasTracker: hasTracker,
    roots,
    error: stickyError,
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
      doneSession: doneThisSession(),
      triaging: counts?.triaging ?? null,
      unprocessed: counts?.unprocessed ?? null,
    },
    tasks,
    questions,
    notes,
    // The workers list is painted from the host's own worker registry, NOT rebuilt empty here: a
    // running worker has to survive every repaint this snapshot competes with (the live tracker
    // subscription pushes one on every write), or its row blinks in and out while it runs.
    agents: agentsWithTaskSummaries(tasks),
    activity: activityFeed(),
    lane: laneState(liveLane, {
      taskId: nextTask?.id ?? null,
      taskSummary: nextTask?.summary ?? null,
      resuming: nextTask?.resuming ?? false,
      messages: counts?.unprocessed ?? 0,
    }),
    ownership,
    dev,
  };
  lastSnapshot = snapshot;
  return snapshot;
}

/**
 * The worker rows the board paints, each carrying the SUMMARY of the task it is on. The worker
 * registry knows the task id; the summary lives on the task rows this snapshot just read, so they
 * are joined here rather than by the webview — the board is a renderer, and "which task is this"
 * should not be a lookup it has to get right.
 */
function agentsWithTaskSummaries(tasks: BoardTask[]): BoardAgent[] {
  // oxlint-disable-next-line typescript/prefer-nullish-coalescing -- `||` is the point here: an EMPTY string (or 0) falls back too, which `??` would keep.
  const summaries = new Map(tasks.map(t => [t.id, t.summary?.trim() || t.ask.trim()]));
  return liveAgents().map(a =>
    a.taskId && summaries.has(a.taskId) ? { ...a, taskSummary: summaries.get(a.taskId) } : a,
  );
}

/** A bounded snapshot for the first paint: never leave the board hanging on a cold daemon open. */
async function boundedSnapshot(): Promise<BoardSnapshot> {
  let handle: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    handle = setTimeout(() => {
      reject(
        new Error(
          'tracker did not answer within 12s (cold daemon open); retrying in the background',
        ),
      );
    }, 12_000);
  });
  try {
    return await Promise.race([buildSnapshot(), timeout]);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log(`BOOT ${message}`);
    stickyError = message;
    // Workers still come from the registry even here: a slow tracker read must not erase the row
    // of a worker that is running perfectly well.
    return {
      connected: false,
      projectDir: null,
      // The picker survives a failed read on purpose: pointing the board at another root is often
      // the FIX for whatever the read failed on, and a blank board with no picker offers no way out.
      root: projectRootDir(),
      rootHasTracker: rootHasTracker(),
      roots: trackerRoots(),
      error: message,
      counts: unreadCounts(),
      tasks: [],
      questions: [],
      notes: [],
      agents: agentsWithTaskSummaries([]),
      activity: activityFeed(),
      lane: laneState(null),
      ownership,
    };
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
function laneState(waitingAgent: null | string, nextUp?: LaneState['nextUp']): LaneState {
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
  const task = phaseOf('task', taskSupervisor?.state());
  const triage = phaseOf('triage', triageSupervisor?.state());
  const validate = phaseOf('validate', validateSupervisor?.state());
  return {
    paused,
    finishing: paused && liveAgents().some(a => a.alive),
    stopping,
    workersAlive: aliveClaims().length,
    foreignWorkers: aliveClaims().filter(c => c.instance !== INSTANCE_ID).length,
    task,
    triage,
    validate,
    validatePending: validateSupervisor?.pending() ?? 0,
    // Only for a lane that IS held: a stale reason next to a running lane would be worse than none.
    laneReason: {
      ...(task !== LanePhase.working && laneReasons.task ? { task: laneReasons.task } : {}),
      ...(triage !== LanePhase.working && laneReasons.triage ? { triage: laneReasons.triage } : {}),
      ...(validate !== LanePhase.working && laneReasons.validate
        ? { validate: laneReasons.validate }
        : {}),
    },
    // ACCOUNTS ON HOLD, and what will run in their place — resolved fresh every frame, so a rule
    // the user adds while a cap is running shows up without a reload (see `limitViews`).
    limits: limitViews({
      assignments: buildAssignments(),
      profiles: loadProfiles(),
      chains: loadLaneChains(),
      disabledProfiles: loadDisabledProfiles(),
      defaultModel: DEFAULT_MODELS[0],
    }),
    // EACH LANE'S CHAIN AS WALKED, so the lane's row can show what it tried before what it runs.
    // Resolved every frame from the same `obstacleIn` the spawn uses, so the colours on the row and
    // the account the worker actually starts on cannot disagree.
    chains: laneChainTraces(),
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

/** Every lane's chain, walked for the board — see `chainTrace`. One read of the settings and the
 *  profiles for all three lanes, because this runs on every frame. */
function laneChainTraces(): { task?: ChainStepView[]; triage?: ChainStepView[]; validate?: ChainStepView[] } {
  const chains = loadLaneChains();
  const profiles = loadProfiles();
  const disabledProfiles = loadDisabledProfiles();
  const out: { task?: ChainStepView[]; triage?: ChainStepView[]; validate?: ChainStepView[] } = {};
  for (const role of ALL_ROLES) {
    const steps = stepsFor(chains, role);
    if (!steps.length) continue;
    out[role] = chainTrace({
      role,
      steps,
      profiles,
      disabledProfiles,
      defaultModel: DEFAULT_MODELS[0],
    });
  }
  return out;
}

/**
 * The counts for a snapshot whose tracker read did NOT happen — every number unknown, not zero.
 * Zeros here are the 2026-09-17 report verbatim: a board reading 0 ready / 0 questions over a
 * tracker holding 46 open tasks, because a failed read arrived as a claim. `doneSession` is the
 * one number this host owns itself (it counts returns, not rows), so it stays real.
 */
function unreadCounts(): BoardCounts {
  return { ...UNREAD_COUNTS, doneSession: doneThisSession() };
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
const { push: queueSnapshotPush } = createSnapshotPusher(async () => {
  try {
    const snap = await buildSnapshot();
    postBoard(panel?.webview, snap);
    postBoard(boardView?.webview, snap);
    await maybeRefreshModels();
  } catch (err) {
    reportBoardIssue(`snapshot failed: ${err instanceof Error ? err.message : String(err)}`);
  }
});

/** The live tracker subscription that drives unattended repaints; null before activation. */
let boardWatch: BoardWatch | undefined;

/** Coalescing window for live pushes: one tracker `step` writes several rows, and the board only
 *  needs the settled result. Short enough to read as instant, long enough to spend one read. */
const LIVE_PUSH_DEBOUNCE_MS = 120;
let livePushTimer: NodeJS.Timeout | undefined;

/** Debounced `queueSnapshotPush`, called from the live-query callback. */
function scheduleLivePush(): void {
  // NOT debounced with the repaint. The task lane enforces its claim off its own `task` LIVE
  // subscription (`task-supervisor.ts`); the validate lane has no subscription of its own, so the
  // board watch — which already covers the `task` table — is where it hears that a row it is
  // validating has moved. Asking late means a validator keeps the lane's one slot for as long as
  // the debounce, so the check runs on the event and only the PAINT waits.
  void validateSupervisor?.enforceClaim();
  clearTimeout(livePushTimer);
  livePushTimer = setTimeout(() => {
    livePushTimer = undefined;
    // THE VALIDATE LANE'S LIVE HALF. It holds no subscription of its own — the board watch already
    // covers `task` — so this is where its backlog SELECT is re-run on a tracker write. Without it
    // the lane heard only about tasks THIS window's task lane finished (`enqueue`), and a row
    // another window moved to `validating` waited for a reload. Debounced with the paint rather
    // than run per row event, unlike the claim check above: one `step` writes several rows and the
    // lane only needs to look once at the settled result.
    validateSupervisor?.wake();
    void queueSnapshotPush();
  }, LIVE_PUSH_DEBOUNCE_MS);
}

/** Stop live repaints and kill the live queries on the shared daemon. Safe to call twice. */
function stopBoardWatch(): void {
  clearTimeout(livePushTimer);
  livePushTimer = undefined;
  boardWatch?.dispose();
  boardWatch = undefined;
}

/** After a snapshot paints from cached/fallback rosters, refresh once discovery settles if it changed. */
let refreshScheduled = false;
function maybeRefreshModels(): Promise<void> {
  if (refreshScheduled) return Promise.resolve();
  refreshScheduled = true;
  return ensureModelsDiscovery()
    .then(() => {
      refreshScheduled = false;
      if (lastSnapshot) {
        // Re-push when any backend's roster source has changed (fallback ↔ cli).
        const profiles = lastSnapshot.dev?.profiles ?? [];
        const backends = new Set(profiles.map(p => p.backend));
        const currentSources = new Map([...backends].map(b => [b, modelsFor(b).source]));
        const previousSources = new Map(
          (lastSnapshot.dev?.modelChoices ?? []).map(mc => [mc.backend, mc.source]),
        );
        const loaded = modelsLoading() !== (lastSnapshot.dev?.modelsLoading ?? false);
        const changed =
          loaded || [...backends].some(b => currentSources.get(b) !== previousSources.get(b));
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
}

/**
 * The store the board is being answered by, in one token. `mem` is an in-process engine, which is
 * a TEST shape and must never be what a real board reads; anything else names the daemon's port
 * and namespace, which is what distinguishes this project's tracker from another project's that
 * merely shares the legacy `agent` namespace.
 */
function describeStore(): string {
  if (process.env.GUIDE_ENGINE === 'mem') return 'mem (in-process)';
  const open = openedConnection();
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
  <title>Progress Harness</title>
  <link rel="stylesheet" href="${cssUri}?v=${assetsVersion}" />
</head>
<body>
  <div id="app"></div>
  <script nonce="${nonce}" src="${mainJs}?v=${assetsVersion}"></script>
</body>
</html>`;
}

export function deactivate(): void {
  stopBoardWatch();
  stopOwnershipWatch();
  resetActivity();
  resetActivityHistory();
  void triageSupervisor?.stop();
  triageSupervisor = undefined;
  void taskSupervisor?.stop();
  taskSupervisor = undefined;
  void validateSupervisor?.stop();
  validateSupervisor = undefined;
  resetAgents();
  disposeGuide();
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
  harness: HarnessContext,
  assignment: WorkerAssignment,
  task: TaskRecord,
): Promise<boolean> {
  const taskId = String(task.id);
  const read = async (): Promise<AttachmentRecord[]> =>
    attachmentsForTask(await connectToRoot(), task);
  let rows;
  try {
    rows = await read();
  } catch (err) {
    // A tracker that cannot be read is not a reason to hold the task — the lane runs, and the
    // worst case is the same one that existed before any of this: a file nobody described.
    log(`vision: could not read the attachments of ${shortTaskId(taskId)} — ${err instanceof Error ? err.message : String(err)}`);
    return true;
  }
  const end = await walkForDescriptions(harness, assignment, rows, read, {
    tag: shortTaskId(taskId),
    context: { title: task.title, acceptanceCriteria: task.acs, originating: task.original },
  });
  if (end.kind === 'clear') return true;
  if (end.kind === 'blocked') return holdForDescription(end, taskId);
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
 * ONE DIFFERENCE, AND IT IS THE BLOCKED CASE. A message has no task to park a question on — that
 * machinery is the tracker's, and it is keyed by task. So when nothing configured can see, triage
 * RUNS: it files the task from the words it has, and the task lane's gate then holds THAT task on
 * the description question, which is the same person answering the same question one step later.
 * Always `true` for that reason — this gate describes, it never stops triage.
 */
async function describedForTriage(
  harness: HarnessContext,
  assignment: WorkerAssignment,
  message: MessageRecord,
): Promise<boolean> {
  const sid = shortId(message.id);
  const read = async (): Promise<AttachmentRecord[]> =>
    attachmentsForMessage(await connectToRoot(), message);
  let rows;
  try {
    rows = await read();
  } catch (err) {
    log(`vision: could not read the attachments of msg:${sid} — ${err instanceof Error ? err.message : String(err)}`);
    return true;
  }
  const end = await walkForDescriptions(harness, assignment, rows, read, {
    context: {
      title: `Triage of a captured message (msg:${sid})`,
      originating: message.text,
    },
  });
  if (end.kind === 'blocked') {
    const line = `nothing configured can read the ${end.attachments.length === 1 ? 'file' : 'files'} on msg:${sid} — triage runs on its words, and the task it files is held on a description`;
    log(`vision ${line}`);
    recordActivity({ kind: 'system', text: line });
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
function visionGateFor(assignment: WorkerAssignment, rows: AttachmentRecord[]): VisionGate {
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
    standIn: () =>
      pickFor({
        role: assignment.role,
        steps: stepsFor(loadLaneChains(), assignment.role),
        profiles: loadProfiles(),
        disabledProfiles: loadDisabledProfiles(),
        need: 'vision',
        capable: (profile, model) =>
          !visionSpent(profile.name, model, unseen) && seeable(profile, model, 'vision'),
        defaultModel: DEFAULT_MODELS[0],
      }).assignment,
  });
}

/** What the files belong to, in the only two shapes that carry them: the task a lane is about to
 *  work, or the message a triage worker is about to read. `tag` is the id the feed marks its lines
 *  with — absent for a message, which has no task row to hang them on yet. */
interface VisionSubject {
  tag?: string;
  context: VisionContext;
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
  harness: HarnessContext,
  assignment: WorkerAssignment,
  rows: AttachmentRecord[],
  reread: () => Promise<AttachmentRecord[]>,
  subject: VisionSubject,
): Promise<VisionEnd> {
  let current = rows;
  for (let hop = 0; hop < MAX_VISION_HOPS; hop += 1) {
    const gate = visionGateFor(assignment, current);
    if (gate.kind !== 'side-run') return gate;
    // Somebody is already looking at one of these — possibly a run whose silence the host gave up
    // waiting on. The lane waits for that answer rather than buying a second one.
    if (gate.attachments.some(a => visionLooking.has(a.sid))) return { kind: 'retry' };
    const outcome = await runVisionSideRun(harness, gate, assignment, subject);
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
  recordActivity({ kind: 'system', text: line, taskId: subject.tag });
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
    recordActivity({ kind: 'system', text: failed, taskId: subject.tag });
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
    recordActivity({ kind: 'system', text: said, taskId: subject.tag });
    void queueSnapshotPush();
    return 'refused';
  }
  const landed = await descriptionsLanded(gate, out, stand, subject);
  countVisionLook(landed ? [] : sids, stand.profile.name, stand.model);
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
  gate: Extract<VisionGate, { kind: 'side-run' }>,
  out: string,
  stand: WorkerAssignment,
  subject: VisionSubject,
): Promise<boolean> {
  let db;
  try {
    db = await connectToRoot();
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
  recordActivity({ kind: 'system', text: salvaged, taskId: subject.tag });
  return true;
}

/**
 * Nothing in reach can look: the task goes out of the pool on a question, which is the machinery
 * the tracker already has for "a person has to decide before this moves". The answer is written to
 * the attachment by the host, and a description a person typed is worth exactly as much as one a
 * model wrote — every later lane reads them identically.
 */
async function holdForDescription(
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
        }),
      ],
      { timeoutMs: 30_000 },
    );
    const line = `held ${shortTaskId(taskId)} — no model in use can read its ${gate.attachments.length === 1 ? 'attachment' : 'attachments'}, so it waits on a description`;
    log(`vision ${line}`);
    recordActivity({ kind: 'system', text: line, taskId: shortTaskId(taskId) });
  } catch (err) {
    log(`vision could not hold ${shortTaskId(taskId)} — ${err instanceof Error ? err.message : String(err)}`);
  }
  void queueSnapshotPush();
  return false;
}
