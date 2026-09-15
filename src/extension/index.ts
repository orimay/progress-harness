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
} from '../shared/protocol.ts';
import { applyWorkerUpdate, liveAgents, resetAgents } from './agents.ts';
import { resolveAssignments } from './assignments.ts';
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
import { PAUSED_KEY, resolvePaused } from './paused-default.ts';
import {
  claudeAccounts,
  deleteProfile,
  opencodeCmd,
  setActiveProfile,
  setOpencodeBin,
  setRoleBinding,
  upsertProfile,
  loadProfiles,
  loadRoles,
  activeProfile,
  DEFAULT_MODELS,
  ALL_ROLES,
  modelsFor,
  modelsLoading,
  ensureModelsDiscovery,
} from './profiles.ts';
import { captureWords } from './capture-intent.ts';
import { createTaskSupervisor, TaskSpawn, type TaskSupervisor } from './task-supervisor.ts';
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
 * SCOPE: `workspaceState`, not `globalState`. A pause is about THIS workspace's harness — its
 * tracker, its backlog, its workers. Pausing the harness while reviewing one project must not
 * silently stop the lanes in another window working on another project, and coming back to a
 * project should restore the switch you left it on.
 *
 * WHAT PAUSE DOES: it stops the NEXT worker, never the one already running. Pause is
 * `supervisor.stop()`, which detaches the live subscription and clears the recheck timer; a worker
 * subprocess that is mid-run keeps its promise and finishes. Killing it would leave a half-written
 * tree and a task checked out `in_progress` with nobody on it. The Board says so on screen
 * (`lane.finishing`), because a worker row still visible after pressing pause otherwise reads as a
 * button that did nothing.
 *
 * WHAT THE DEFAULT IS: paused. Opening the board must not spawn anything — see
 * `paused-default.ts` for the reasoning and for how never-set is told apart from stored-false.
 */

/** Mirror of `workspaceState[PAUSED_KEY]`, read once at activation. Paused until proven otherwise:
 *  a module that has not run `activate()` yet must never let a supervisor start. */
let paused = true;

/** Apply the switch: persist it, stop or restart both supervisors, repaint every board. */
async function applyPaused(context: vscode.ExtensionContext, next: boolean): Promise<void> {
  paused = next;
  await context.workspaceState.update(PAUSED_KEY, next);
  log(`spawning ${next ? 'paused' : 'resumed'} by the user`);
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
  // Read with NO fallback on purpose: `get(KEY, false)` would make a workspace that has never
  // touched the switch indistinguishable from one where the user resumed it, and the first case
  // must default to PAUSED while the second must be honoured.
  const pausedPref = resolvePaused(context.workspaceState.get<boolean>(PAUSED_KEY));
  paused = pausedPref.paused;
  log(`automatic spawning is ${paused ? 'PAUSED' : 'RUNNING'} — ${pausedPref.reason}`);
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
    log(`runtime root: ${root}`);
  } catch (err) {
    reportBoardIssue(
      `tracker runtime init failed (root=${projectRootDir()}): ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  // Repaint on tracker writes instead of on button presses: a LIVE SELECT over the board's tables
  // pushes a fresh snapshot to every open surface, so a `step` call made anywhere else (another
  // terminal, a worker agent, another window) shows up here on its own. Coalesced, because one
  // tracker write is often several row writes and the board only needs the settled result.
  try {
    boardWatch = watchBoard(() => scheduleLivePush(context));
    context.subscriptions.push({ dispose: () => stopBoardWatch() });
  } catch (err) {
    reportBoardIssue(
      `live tracker subscription failed: ${err instanceof Error ? err.message : String(err)}`,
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
      await runGuide(['capture-message', words]);
      return pushSnapshot(context);
    }
    case 'parkAnswer':
      return parkAnswer(msg.taskId, msg.questionId, msg.answer).then(() => pushSnapshot(context));
    case 'upsertProfile':
      await upsertProfile(msg.profile);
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
    workerTimeoutMs: cfg.get<number>('workerTimeoutMs', 180_000),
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
let triageSupervisor: TriageSupervisor | undefined;

function startTriageSupervisor(context: vscode.ExtensionContext): void {
  triageSupervisor = createTriageSupervisor({
    connect: () => {
      setGuideRuntime(projectRootDir());
      return connectGuide();
    },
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
    connect: () => {
      setGuideRuntime(projectRootDir());
      return connectGuide();
    },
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

/** Resolve the tracker project root: explicit setting → first workspace folder → cwd. */
function projectRootDir(): string {
  const configured = vscode.workspace
    .getConfiguration('progressHarness')
    .get<string>('projectRoot');
  if (configured) return configured;
  return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? process.cwd();
}

/** Build the full dashboard snapshot by querying the vendored tracker in-process. */
async function buildSnapshot(): Promise<BoardSnapshot> {
  setGuideRuntime(projectRootDir());
  const projectDir = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? null;
  const { counts, tasks, questions, liveLane, nextTask, error: boardError } = await getBoardData();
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
      claudeAccounts: claudeAccounts(),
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
      error: message,
      counts: emptyCounts(),
      tasks: [],
      questions: [],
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
  return {
    paused,
    finishing: paused && liveAgents().some(a => a.alive),
    task: phase(taskSupervisor?.state()),
    triage: phase(triageSupervisor?.state()),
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
