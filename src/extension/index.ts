import { join } from 'path';
import * as vscode from 'vscode';
import {
  LanePhase,
  type HostMessage,
  type WebviewIntent,
  type BoardSnapshot,
  type WorkerRole,
  type BoardCounts,
  type ModelChoice,
  type LaneState,
  type TrackerRootOption,
} from '../shared/protocol.ts';
import {
  createGuideDir,
  guideDirPath,
  hasGuideDir,
  setGuideDirCreation,
} from '../tracker/db/guide-dir.ts';
import { applyWorkerUpdate, liveAgents, resetAgents } from './agents.ts';
import { resolveAssignments } from './assignments.ts';
import { captureWords } from './capture-intent.ts';
import {
  getBoardData,
  disposeGuide,
  runGuide,
  setGuideRuntime,
  watchBoard,
  connectGuide,
  type BoardWatch,
} from './guide.ts';
import { type WorkerAssignment, type HarnessContext } from './harness.ts';
import { runWorker } from './harness.ts';
import { LEGACY_PAUSED_KEY, PAUSED_AT_ACTIVATION } from './paused-default.ts';
import {
  discoverAccounts,
  deleteProfile,
  opencodeCmd,
  setActiveProfile,
  setOpencodeBin,
  setRoleBinding,
  useAccount,
  loadProfiles,
  loadRoles,
  activeProfile,
  DEFAULT_MODELS,
  ALL_ROLES,
  modelsFor,
  modelsLoading,
  ensureModelsDiscovery,
} from './profiles.ts';
import { createTaskSupervisor, TaskSpawn, type TaskSupervisor } from './task-supervisor.ts';
import { enumerateRoots, fsScanIo, relationOf, resolveRootChoice } from './tracker-roots.ts';
import { createTriageSupervisor, TriageSpawn, type TriageSupervisor } from './triage-supervisor.ts';

/** The single webview board. Only one at a time; reusing a panel avoids a fresh Vue boot each open. */
let panel: vscode.WebviewPanel | undefined;

/** The activity-bar `progressHarness.board` view, when open. Shares the same Vue shell as `panel`. */
let boardView: vscode.WebviewView | undefined;

/** The most recently computed snapshot; re-sent on resubscribe so a slow open never shows a blank board. */
let lastSnapshot: BoardSnapshot | undefined;

/** User-visible diagnostics: everything the extension does lands here for debugging failures. */
const output = vscode.window.createOutputChannel('Progress Harness');
function log(...args: unknown[]): void {
  output.appendLine(args.map(String).join(' '));
}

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

/** Apply the switch: stop or restart both supervisors, repaint every board. Not persisted. */
async function applyPaused(context: vscode.ExtensionContext, next: boolean): Promise<void> {
  paused = next;
  log(`spawning ${next ? 'paused' : 'resumed'} by the user — for this session only`);
  if (next) {
    // Detach both lanes. Neither call touches a worker that is already running.
    await triageSupervisor?.stop();
    await taskSupervisor?.stop();
  } else {
    triageSupervisor?.start();
    taskSupervisor?.start();
    // Resuming is also a "look again": a lane held behind an attempt cap from before the pause
    // should not stay stuck just because the user's switch went back on.
    triageSupervisor?.retry();
    taskSupervisor?.retry();
  }
  await pushSnapshot(context);
}

export function activate(context: vscode.ExtensionContext): void {
  log('activating');
  // CLOSE THE CREATION GATE BEFORE ANYTHING ELSE RUNS. Opening a board is a read; from here on,
  // no code path may create a `.guide/` as a side effect of connecting (see guide-dir.ts). The one
  // permitted creation is `createTrackerForWrite`, reached only by the user adding a task.
  setGuideDirCreation(false);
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
      vscode.commands.registerCommand('progress-harness.openPanel', () => openPanel(context)),
      // Not a spawn: both lanes spawn themselves. This is the "look again" the two supervisors
      // expose, for when a lane went `held` and the reason (an unbound profile, a rejected model)
      // has since been fixed. It can never produce a second concurrent worker.
      vscode.commands.registerCommand('progress-harness.run', () => {
        taskSupervisor?.retry();
        triageSupervisor?.retry();
        taskSupervisor?.retry();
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
              (msg: WebviewIntent) =>
                void handleIntent(context, webviewView.webview, msg).catch(err => {
                  reportBoardIssue(
                    `intent ${msg.type} failed: ${err instanceof Error ? err.message : String(err)}`,
                  );
                }),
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
            void pushSnapshot(context);
          }
        })(),
        { webviewOptions: { retainContextWhenHidden: true } },
      ),
      // Rebuild snapshots when settings change (e.g. profiles/roles edited in Settings UI).
      vscode.workspace.onDidChangeConfiguration(e => {
        if (!e.affectsConfiguration('progressHarness')) return;
        pushSnapshot(context);
        // A lane that was held because no worker could be started deserves another look the moment
        // the setting behind that is changed — otherwise fixing the profile would need a reload.
        triageSupervisor?.retry();
        taskSupervisor?.retry();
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

  // Repaint on tracker writes instead of on button presses: a LIVE SELECT over the board's tables
  // pushes a fresh snapshot to every open surface, so a `step` call made anywhere else (another
  // terminal, a worker agent, another window) shows up here on its own. Coalesced, because one
  // tracker write is often several row writes and the board only needs the settled result.
  // A folder with no tracker is subscribed to NOTHING: opening the connection is what used to
  // create `.guide/` there. The subscription attaches the moment a root that has one is picked.
  context.subscriptions.push({ dispose: () => stopBoardWatch() });
  if (rootHasTracker()) {
    try {
      boardWatch = watchBoard(() => scheduleLivePush(context));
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
    startTaskSupervisor(context);
  } catch (err) {
    reportBoardIssue(
      `task supervisor failed to start: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  vscode.commands.executeCommand('setContext', 'progressHarness.active', true);
  log('activated');
  pushSnapshot(context).catch(err =>
    reportBoardIssue(
      `initial snapshot failed: ${err instanceof Error ? err.message : String(err)}`,
    ),
  );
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
      localResourceRoots: [
        vscode.Uri.joinPath(context.extensionUri, 'media'),
        vscode.Uri.joinPath(context.extensionUri, 'dist', 'web'),
      ],
    },
  );

  panel.webview.onDidReceiveMessage(
    (msg: WebviewIntent) => void handleIntent(context, panel!.webview, msg),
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
  pushSnapshot(context);
}

/** Handle an intent from a Vue webview (panel or activity-bar view) and act. */
async function handleIntent(
  context: vscode.ExtensionContext,
  sender: vscode.Webview,
  msg: WebviewIntent,
): Promise<void> {
  setGuideRuntime(projectRootDir());
  switch (msg.type) {
    case 'boot':
    case 'resubscribe':
      return post(sender, { type: 'snapshot', payload: lastSnapshot ?? (await boundedSnapshot()) });
    case 'webviewError':
      return void reportBoardIssue(`webview: ${msg.message}${msg.stack ? `\n${msg.stack}` : ''}`);
    case 'webviewEcho':
      return void log('webview booted and mounted');
    case 'createTask': {
      // Queue the words the user typed. `capture-message` takes PLAIN USER WORDS and drops
      // anything else as "not user words" — a JSON payload here filed NOTHING. See capture-intent.
      const words = captureWords(msg);
      if (words === '') return;
      // Adding a task in a folder with no tracker is the one thing that may create one — and the
      // only one. See `createTrackerForWrite`.
      createTrackerForWrite();
      await runGuide(['capture-message', words]);
      attachToRoot(context);
      return pushSnapshot(context);
    }
    case 'parkAnswer':
      return parkAnswer(msg.taskId, msg.questionId, msg.answer).then(() => pushSnapshot(context));
    case 'acknowledgeNote':
      return acknowledgeNote(msg.noteId).then(() => pushSnapshot(context));
    case 'useAccount':
      // The one act that creates a profile: bind one DISCOVERED account. The stored shape is
      // derived from that account by the host — the webview never names or invents one.
      await useAccount(msg.accountId);
      return pushSnapshot(context);
    case 'deleteProfile':
      await deleteProfile(msg.name);
      return pushSnapshot(context);
    case 'setActiveProfile':
      await setActiveProfile(msg.name);
      return pushSnapshot(context);
    case 'refreshAccounts':
      // Account discovery is cheap and re-read every snapshot; force one now.
      return pushSnapshot(context);
    case 'setPaused':
      return applyPaused(context, msg.paused);
    case 'setTrackerRoot':
      return selectTrackerRoot(context, msg.dir);
    case 'setRoleBinding':
      await setRoleBinding(msg.role, msg.profile, msg.model, msg.effort);
      return pushSnapshot(context);
    case 'stopWorker':
      // Workers are one-shot subprocesses; the gate re-polls, so a stop surfaces as a wait.
      return;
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
        vscode.window.showInformationMessage(
          `progress-harness: opencode set to ${picked[0].fsPath}`,
        );
      }
      return pushSnapshot(context);
    }
  }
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
    workerTimeoutMs: cfg.get<number>('workerTimeoutMs', 1_800_000),
    onUpdate: upd => {
      applyWorkerUpdate(upd);
      void pushSnapshot(context);
    },
  };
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
const heldReasons: { task?: string; triage?: string } = {};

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
      await runWorker(harness, triage, { role: 'triage', messageId: String(message.id) });
      return TriageSpawn.worked;
    },
    onState: (state, detail) => {
      heldReasons.triage = state === 'held' ? detail : undefined;
      log(`triage supervisor: ${state} — ${detail}`);
      void pushSnapshot(context);
    },
  });
  // Not started when the user's switch is off: the object must exist either way so resuming is a
  // `start()` and not a re-activation.
  if (!paused) triageSupervisor.start();
}

/**
 * The task supervisor: one worker per servable task, one at a time, spawned because work is ready
 * rather than because a button was pressed. "Servable" is the tracker's own `nextLeaf` walk — see
 * `task-supervisor.ts`. Started at activation unless the user's start/pause switch is off, and
 * toggled by it — together with its triage twin — thereafter (see `applyPaused`).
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
      const worked = await runWorker(harness, assignment, { role: 'task', taskId });
      // The independent validate pass runs INSIDE this promise, so it counts against the same
      // one-at-a-time cap: no second agent is alive beside it, and the next task cannot start
      // until it has returned.
      const validate = harness.assignments.validate;
      if (validate)
        await runWorker(harness, validate, {
          role: 'validate',
          taskId: worked.workedTaskId ?? taskId,
        });
      return TaskSpawn.worked;
    },
    onState: (state, detail) => {
      heldReasons.task = state === 'held' ? detail : undefined;
      log(`task supervisor: ${state} — ${detail}`);
      void pushSnapshot(context);
    },
  });
  // See the triage twin: created always, started only when the user's switch is on.
  if (!paused) taskSupervisor.start();
}

async function parkAnswer(taskId: string, questionId: string, answer: string): Promise<void> {
  const payload = JSON.stringify({ page: 'answer', task: taskId, question: questionId, answer });
  await runGuide(['step', payload], { timeoutMs: 30_000 });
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
  setGuideRuntime(dir);
  log(
    `tracker root switched to ${dir} (${relation ?? 'unrelated'} of ${previous}) — ` +
      (hasGuideDir(dir)
        ? `tracker at ${guideDirPath(dir)}`
        : 'no tracker here yet; the board stays empty until you add a task'),
  );
  lastSnapshot = undefined;
  attachToRoot(context);
  await pushSnapshot(context);
}

/** (Re)attach the live subscription and the two lanes to whatever root is current. A folder with
 *  no tracker gets neither: there is nothing to subscribe to, and opening one would create it. */
function attachToRoot(context: vscode.ExtensionContext): void {
  if (!rootHasTracker()) return;
  try {
    // One subscription at a time: re-attaching over a live one would orphan its live query.
    if (!boardWatch) boardWatch = watchBoard(() => scheduleLivePush(context));
  } catch (err) {
    reportBoardIssue(
      `live tracker subscription failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!paused) {
    triageSupervisor?.start();
    taskSupervisor?.start();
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
}

/** Build the full dashboard snapshot by querying the vendored tracker in-process. */
async function buildSnapshot(): Promise<BoardSnapshot> {
  const root = projectRootDir();
  setGuideRuntime(root);
  const projectDir = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? null;
  const roots = trackerRoots();
  const hasTracker = hasGuideDir(root);
  // A root with no tracker is NOT read: `getBoardData` connects, and connecting is what used to
  // mint `.guide/` in whatever folder the panel happened to open on. An empty board with the
  // picker on it is the honest answer — and the counts are empty by default, as asked.
  const {
    counts,
    tasks,
    questions,
    notes,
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
        liveLane: null,
        nextTask: null,
        error: null,
      };
  const assignments = buildAssignments();
  const profiles = loadProfiles();
  // Discover which models each in-use backend (claude/opencode CLI) offers, so the dashboard can
  // pick per-role models from reality instead of asking users to type ids they may not know.
  // paint the cached/fallback roster immediately, then refresh once discovery settles.
  const modelChoices: ModelChoice[] = [];
  for (const backend of new Set(profiles.map(p => p.backend))) {
    modelChoices.push({ backend, ...modelsFor(backend) });
  }
  if (counts !== null && !boardError) stickyError = null;
  else if (boardError) stickyError = boardError;
  const snapshot: BoardSnapshot = {
    connected: counts !== null,
    projectDir,
    root,
    rootHasTracker: hasTracker,
    roots,
    error: stickyError,
    counts: {
      open: counts?.open ?? 0,
      active: counts?.active ?? 0,
      parked: counts?.parked ?? 0,
      questions: counts?.questions ?? 0,
      doneToday: 0,
      triaging: counts?.triaging ?? 0,
      unprocessed: counts?.unprocessed ?? 0,
    },
    tasks,
    questions,
    notes,
    // The workers list is painted from the host's own worker registry, NOT rebuilt empty here: a
    // running worker has to survive every repaint this snapshot competes with (the live tracker
    // subscription pushes one on every write), or its row blinks in and out while it runs.
    agents: liveAgents(),
    lane: laneState(liveLane, {
      taskId: nextTask?.id ?? null,
      taskSummary: nextTask?.summary ?? null,
      messages: counts?.unprocessed ?? 0,
    }),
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
  lastSnapshot = snapshot;
  return snapshot;
}

/** A bounded snapshot for the first paint: never leave the board hanging on a cold daemon open. */
async function boundedSnapshot(): Promise<BoardSnapshot> {
  let handle: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    handle = setTimeout(
      () =>
        reject(
          new Error(
            'tracker did not answer within 12s (cold daemon open); retrying in the background',
          ),
        ),
      12_000,
    );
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
      counts: emptyCounts(),
      tasks: [],
      questions: [],
      notes: [],
      agents: liveAgents(),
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
  return {
    paused,
    finishing: paused && liveAgents().some(a => a.alive),
    task,
    triage,
    // Only for a lane that IS held: a stale reason next to a running lane would be worse than none.
    heldReason: {
      ...(task === LanePhase.held && heldReasons.task ? { task: heldReasons.task } : {}),
      ...(triage === LanePhase.held && heldReasons.triage ? { triage: heldReasons.triage } : {}),
    },
    waitingAgent,
    nextUp,
  };
}

function emptyCounts(): BoardCounts {
  return { open: 0, active: 0, parked: 0, questions: 0, doneToday: 0, triaging: 0, unprocessed: 0 };
}

/** Push a fresh snapshot to every open board surface (panel + activity-bar view). Never throws. */
function pushSnapshot(context: vscode.ExtensionContext): Promise<void> {
  void context;
  return buildSnapshot()
    .then(snap => {
      post(panel?.webview, { type: 'snapshot', payload: snap });
      post(boardView?.webview, { type: 'snapshot', payload: snap });
    })
    .then(() => maybeRefreshModels())
    .catch(err => {
      reportBoardIssue(`snapshot failed: ${err instanceof Error ? err.message : String(err)}`);
    });
}

/** The live tracker subscription that drives unattended repaints; null before activation. */
let boardWatch: BoardWatch | undefined;

/** Coalescing window for live pushes: one tracker `step` writes several rows, and the board only
 *  needs the settled result. Short enough to read as instant, long enough to spend one read. */
const LIVE_PUSH_DEBOUNCE_MS = 120;
let livePushTimer: NodeJS.Timeout | undefined;

/** Debounced `pushSnapshot`, called from the live-query callback. */
function scheduleLivePush(context: vscode.ExtensionContext): void {
  clearTimeout(livePushTimer);
  livePushTimer = setTimeout(() => {
    livePushTimer = undefined;
    void pushSnapshot(context);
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
        if (changed) pushSnapshot({} as vscode.ExtensionContext);
      }
    })
    .catch(() => {
      refreshScheduled = false;
    });
}

function post(webview: vscode.Webview | undefined, msg: HostMessage): void {
  webview?.postMessage(msg);
}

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
  void triageSupervisor?.stop();
  triageSupervisor = undefined;
  void taskSupervisor?.stop();
  taskSupervisor = undefined;
  resetAgents();
  disposeGuide();
}
