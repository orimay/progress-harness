import { rmSync } from 'node:fs';
import { join } from 'path';
import { RecordId } from 'surrealdb';
import * as vscode from 'vscode';
import type { SilenceReport, SilenceRuling } from './agent-runtime.ts';
import { UNREAD_COUNTS } from '../shared/empty-board.ts';
import {
  type BoardAgent,
  type BoardCounts,
  type BoardSnapshot,
  type BoardTask,
  type HostMessage,
  LanePhase,
  type LaneState,
  type LaneSupervision,
  type ModelChoice,
  type TrackerRootOption,
  type WebviewIntent,
  type WorkerRole,
} from '../shared/protocol.ts';
import { captureAttachments } from '../tracker/db/attachments.ts';
import { openedConnection } from '../tracker/db/daemon.ts';
import {
  clearStopRequest,
  createGuideDir,
  guideDirPath,
  hasGuideDir,
  requestStop,
  setGuideDirCreation,
} from '../tracker/db/guide-dir.ts';
import { findTaskByShortId, listTasksAwaitingValidation } from '../tracker/db/tasks.ts';
import { addedAccountDir } from './accounts.ts';
import {
  activityFeed,
  doneThisSession,
  foldWorkLog,
  noteDoneTotal,
  recordActivity,
  resetActivity,
} from './activity.ts';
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
import { boardReadDelta, frameDelta, type BoardReadFacts } from './board-diagnostics.ts';
import { createFrameSender, type FrameSender } from './board-frames.ts';
import { capturedMessageId, captureWords } from './capture-intent.ts';
import { startClaudeLogin } from './claude-login.ts';
import { cachedFor } from './config-cache.ts';
import { resolveExecutable } from './exec.ts';
import {
  type BoardWatch,
  connectGuide,
  disposeGuide,
  getBoardData,
  observeGuideConnection,
  runGuide,
  setGuideRuntime,
  watchBoard,
} from './guide.ts';
import { type HarnessContext, type WorkerAssignment } from './harness.ts';
import { runWorker } from './harness.ts';
import { intentFailureMessage } from './intent-failure.ts';
import { intentListener } from './intent-listener.ts';
import { appendLogLine, logFilePath, setLogFileRoot } from './log-file.ts';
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
  loadProfiles,
  loadRoles,
  modelsFor,
  modelsLoading,
  opencodeCmd,
  setActiveProfile,
  setOpencodeBin,
  setRoleBinding,
  useAccount,
} from './profiles.ts';
import { createSnapshotPusher } from './snapshot-pusher.ts';
import { releaseStrandedTasks } from './stranded-tasks.ts';
import {
  descendantsOf,
  judgeRunner,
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
let lastBoardFacts: null | BoardReadFacts = null;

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

/** Apply the switch: stop or restart both supervisors, repaint every board. Not persisted. */
async function applyPaused(context: vscode.ExtensionContext, next: boolean): Promise<void> {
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
    // Resuming is also a "look again": a lane held behind an attempt cap from before the pause
    // should not stay stuck just because the user's switch went back on.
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
 * WHY IT HAS TO EXIST. `maxAttemptsPerTask` is a LATCH, deliberately: a lane that spawned three
 * back-to-back workers on one task and got no footprint from any of them stops spawning, or it
 * would spin on the same wall forever. Nothing clears that by itself while the task stays the
 * servable one, and every other path into `retry()` is somewhere the reader of a held lane is not
 * — the resume half of the pause switch, the `progress-harness.run` palette command, a settings
 * change, a tracker reconnect. The measured consequence was that recovering a held lane meant
 * reloading the window, which `retry()`'s own doc comment says it exists to make unnecessary.
 *
 * It is per-lane on purpose. `retry()` is a supervisor's method and a held triage lane and a held
 * task lane are two different situations; the button is rendered on the lane row that is held, so
 * the press names the lane it is about.
 *
 * Spawning nothing is a legitimate outcome: if the cause is still there the lane goes straight back
 * to `held` with a freshly logged reason, which is the honest answer to "look again".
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
    .map(c => c.subject as string);
  for (const orphan of reapForeignWorkers()) {
    const line = `stopped an orphaned ${orphan.role} worker (pid ${orphan.pid}) left running by a previous window`;
    log(line);
    recordActivity({ kind: 'system', text: line });
  }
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
        queueSnapshotPush();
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
  queueSnapshotPush();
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
    case 'acknowledgeQuestion':
      return acknowledgeQuestion(msg.taskId, msg.questionId).then(queueSnapshotPush);
    case 'addClaudeAccount':
      return addClaudeAccount();
    case 'removeClaudeAccount':
      return removeClaudeAccount(msg.accountId);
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
    case 'lookAgain':
      return lookAgain(msg.role);
    case 'moveTask':
      return moveTask(msg.taskId, msg.before, msg.after).then(queueSnapshotPush);
    case 'parkAnswer':
      return parkAnswer(msg.taskId, msg.questionId, msg.answer).then(queueSnapshotPush);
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
    case 'setActiveProfile':
      await setActiveProfile(msg.name);
      invalidateConfigSection();
      return queueSnapshotPush();
    case 'setPaused':
      return applyPaused(context, msg.paused);
    case 'setRoleBinding':
      await setRoleBinding(msg.role, msg.profile, msg.model, msg.effort);
      invalidateConfigSection();
      return queueSnapshotPush();
    case 'setTrackerRoot':
      return selectTrackerRoot(context, msg.dir);
    case 'stopWorkers':
      return stopWorkersNow(context);
    case 'stopOtherSessions':
      return stopOtherSessions();
    case 'stopWorker':
      // Workers are one-shot subprocesses; the gate re-polls, so a stop surfaces as a wait.
      return;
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
    roles: loadRoles(),
    activeProfile: activeProfile(),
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
    onSilence: report => {
      const judgeAsg = assignments.validate ?? assignments.task;
      return ruleOnSilence(
        report,
        judgeAsg ? judgeRunner(judgeAsg.profile, judgeAsg.model, { cwd: projectRoot }) : undefined,
      );
    },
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
  delete supervised[lane];
  delete supervisorNotes[lane];
  delete supervisedContext[lane];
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
      { ...report, descendants: descendantsOf(report.pid), taskView, transcripts },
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
async function stillHeld(taskId: string): Promise<boolean> {
  try {
    const db = await connectToRoot();
    const task = await findTaskByShortId(db, taskId);
    return task?.state === 'in_progress';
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
    ask: `The worker on ${names} was stopped by the supervisor: ${reason}. The supervisor could not settle this one on its own, which is why it is with you. Nothing will pick the task up until you answer, because the next worker would most likely go the same way. Should it be tried again as it stands, or does something about it need to change first?`,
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
async function onSupervisorStop(stop: {
  lane: WorkerRole;
  taskId?: string;
  reason: string;
  release: boolean;
}): Promise<void> {
  const freeze = pendingFreeze[stop.lane];
  const parts = pendingSplit[stop.lane];
  const view = supervisedContext[stop.lane];
  delete pendingFreeze[stop.lane];
  delete pendingSplit[stop.lane];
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
  if (!(await stillHeld(stop.taskId))) {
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
    log(
      `supervisor could not park a question on ${stop.taskId}: ${err instanceof Error ? err.message : String(err)}`,
    );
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
    if (!out.includes(`✓ split`)) {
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
 * Why each lane is HELD, in the supervisor's own words — the same string its `onState` logged.
 * Kept so the board can say what actually stopped the lane instead of guessing; cleared the
 * moment that lane leaves `held`.
 */
const heldReasons: { task?: string; triage?: string; validate?: string } = {};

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
      // ONE worker, ONE message, awaited to completion: the supervisor spawns the next only after
      // this promise settles, which is what makes "one triage worker at a time" true.
      await runWorker(harness, triage, {
        role: 'triage',
        messageId: String(message.id),
      });
      return TriageSpawn.worked;
    },
    onState: (state, detail) => {
      heldReasons.triage = state === 'held' ? detail : undefined;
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
      // ONE worker, ONE task, awaited to completion: the supervisor spawns the next only after
      // this promise settles, which is what makes "one task worker at a time" true.
      const worked = await runWorker(harness, assignment, {
        role: 'task',
        taskId,
        resume: task.state === 'in_progress',
      });
      // ONLY A FINISHED UNIT OF WORK IS HANDED OVER. This used to enqueue on EVERY return, on the
      // strength of the worker having called `start` — so a worker that resumed, logged a next
      // step and quit sent its still-in-progress task to a validator, which then had to notice the
      // row was not `validating` and drop it. Measured on task:tmmhvmhc5ply524j9wp2: 30 handovers,
      // 30 drops, and for one window a validator and a task worker painted on the same task.
      // The worker's own step calls say whether it ended anything; nothing else has to guess.
      if (worked.footprint !== 'ended') return spawnFor(worked.footprint);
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
    // group (`stopWorkersFor`), say so in the log and the feed, and let the spawn promise settle
    // when it exits. Never silent: a worker disappearing is exactly what must be visible.
    stopWorker: (task, state) => {
      const taskId = String(task.id);
      // Scoped to THIS lane's role: a validator may legitimately be running on the same task id,
      // and it answers to the validate lane's own claim, not to this one.
      const stopped = stopWorkersFor(taskId, 'task');
      if (stopped.length === 0) return;
      const line = `stopped the task worker on ${shortTaskId(taskId)} — the task is "${state}" now, not in progress, so its unit of work is finished`;
      log(line);
      recordActivity({ kind: 'system', text: line, taskId: shortTaskId(taskId) });
      void queueSnapshotPush();
    },
    onState: (state, detail) => {
      heldReasons.task = state === 'held' ? detail : undefined;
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
let validateSupervisor: ValidateSupervisor | undefined;

function startValidateSupervisor(context: vscode.ExtensionContext): void {
  validateSupervisor = createValidateSupervisor({
    spawn: async taskId => {
      const harness = buildHarnessContext(context);
      const validate = harness?.assignments.validate;
      if (!harness || !validate) {
        log(
          'validate: a finished task is waiting but no validate profile is configured — set one in the Profiles tab',
        );
        return ValidateSpawn.skipped;
      }
      // ONE worker, ONE task, awaited to completion: this lane spawns the next only after this
      // promise settles. It does NOT hold up the task lane, which is the point of the split.
      await runWorker(harness, validate, { role: 'validate', taskId });
      return ValidateSpawn.worked;
    },
    onState: (state, detail) => {
      heldReasons.validate = state === 'held' ? detail : undefined;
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
    // SIGTERM its group (`stopWorkersFor`, never a kill) and say so. Same shape as the task lane's.
    stopWorker: (taskId, state) => {
      // Scoped to THIS lane's role — the task worker on the same id is not this lane's to stop.
      const stopped = stopWorkersFor(taskId, 'validate');
      if (stopped.length === 0) return;
      const line = `stopped the validate worker on ${shortTaskId(taskId)} — the task is "${state}" now, not awaiting validation, so its check is finished`;
      log(line);
      recordActivity({ kind: 'system', text: line, taskId: shortTaskId(taskId) });
      void queueSnapshotPush();
    },
  });
  // See the twins: created always, started only when the user's switch is on.
  if (!paused) validateSupervisor.start();
}

async function parkAnswer(taskId: string, questionId: string, answer: string): Promise<void> {
  const payload = JSON.stringify({
    page: 'answer',
    task: taskId,
    question: questionId,
    answer,
  });
  await runGuide(['step', payload], { timeoutMs: 30_000 });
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
 * The USER clears an answered/settled question off the board's answered list. Routed through the
 * SAME `question` step page an agent would use, so its refusals (a question still open, an already
 * acknowledged one) hold for the dashboard too. Never a delete — see
 * `TaskQuestion.acknowledged_at`, and `{"page":"question","acknowledge":true}` reads the row back.
 */
async function acknowledgeQuestion(taskId: string, questionId: string): Promise<void> {
  const payload = JSON.stringify({
    page: 'question',
    task: taskId,
    question: questionId,
    acknowledge: true,
  });
  await runGuide(['step', payload], { timeoutMs: 30_000 });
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
  recordActivity({ kind: 'system', text: `board switched to ${dir}` });
  attachToRoot(context);
  await queueSnapshotPush();
}

/** (Re)attach the live subscription and the two lanes to whatever root is current. A folder with
 *  no tracker gets neither: there is nothing to subscribe to, and opening one would create it. */
function attachToRoot(context: vscode.ExtensionContext): void {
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
      roles: loadRoles(),
      activeProfile: activeProfile(),
      accounts: discoverAccounts(),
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
    answeredQuestions,
    answeredQuestionsMore,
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
        answeredQuestions: [],
        answeredQuestionsMore: 0,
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
    answeredQuestions,
    answeredQuestionsMore,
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
      answeredQuestions: [],
      answeredQuestionsMore: 0,
      agents: agentsWithTaskSummaries([]),
      activity: activityFeed(),
      lane: laneState(null),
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
    // `stopped` here means "not up yet" (activation still in flight), which reads as idle.
    return LanePhase.idle;
  };
  const task = phase(taskSupervisor?.state());
  const triage = phase(triageSupervisor?.state());
  const validate = phase(validateSupervisor?.state());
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
    heldReason: {
      ...(task === LanePhase.held && heldReasons.task ? { task: heldReasons.task } : {}),
      ...(triage === LanePhase.held && heldReasons.triage ? { triage: heldReasons.triage } : {}),
      ...(validate === LanePhase.held && heldReasons.validate
        ? { validate: heldReasons.validate }
        : {}),
    },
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
          queueSnapshotPush();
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
    `media-src ${webview.cspSource}`,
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
  resetActivity();
  void triageSupervisor?.stop();
  triageSupervisor = undefined;
  void taskSupervisor?.stop();
  taskSupervisor = undefined;
  void validateSupervisor?.stop();
  validateSupervisor = undefined;
  resetAgents();
  disposeGuide();
}
