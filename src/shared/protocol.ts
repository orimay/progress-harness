/**
 * Message protocol between the VSCode webview (Vue dashboard) and the extension host.
 *
 * The webview is a sandboxed iframe: it cannot import the shared progress-guide engine or touch
 * SurrealDB — everything crosses this typed channel. The extension host owns the harness loop,
 * the gate decisions, the LLM driver, and all tracker reads/writes; the webview only renders and
 * sends intents.
 *
 * All frames are `{ type, ... }` discriminated unions. Host -> webview are "push" snapshots;
 * webview -> host are "intent" requests. The snapshot rollups are the only way state flows down,
 * so the UI can render from a single reactive source.
 */

/** Worker roles a profile can be bound to, and the lanes the dashboard can spawn. */
export type WorkerRole = 'task' | 'triage' | 'validate';

/**
 * How hard a model should think, in the level names the BACKEND itself reports — never a fixed
 * union: Claude Code calls these `--effort` levels (`low`…`max`, per model), while opencode calls
 * them model `variants` and every model reports its own set (`minimal`, `thinking`, `none`, …).
 * A level is only ever offered when the model reported it (see `ModelInfo.effortLevels`).
 */
export type EffortLevel = string;

/** What engine the profile's workers run through. */
export type ProfileBackend = 'claude' | 'opencode';

/**
 * A provider account this extension may run workers as. No secrets are stored by the extension:
 * `claude` runs through the official CLI with a signed-in Claude Code credential profile
 * (`claude -p --profile <name>`); `opencode` runs through the installed opencode CLI and its own
 * auth (`opencode run`).
 */
export interface Profile {
  /** Slot name shown in the dashboard. */
  name: string;
  backend: ProfileBackend;
  /** Claude Code credential profile to run as (`''` = the CLI's default sign-in). Only for `claude`. */
  claudeProfile?: string;
  /** Model ids this profile offers to the per-role pickers. Editable in the dashboard. */
  models: string[];
  /** Best-effort account label (email/org) reported by the CLI, for display only. */
  account?: string;
}

/** Which profile (+ which of its models) does a given kind of work. */
export interface RoleBinding {
  role: WorkerRole;
  profile: string;
  model?: string;
  /** Effort level for this stage's workers (claude `--effort <level>`, opencode `--variant
   *  <level>`); unset = the CLI's default. Only ever one of the bound model's own levels. */
  effort?: EffortLevel;
}

/** One selectable model with what the CLI reported about it (or our annotated fallback). */
export interface ModelInfo {
  id: string;
  /** Human name if the CLI reports one (e.g. "Claude Sonnet 4.5"). */
  label?: string;
  provider?: string;
  /** e.g. "tool use", "vision", "extended thinking", "computer use". */
  capabilities?: string[];
  /** Context window in tokens. */
  contextWindow?: number;
  /** Max output tokens. */
  maxOutput?: number;
  /** USD per 1M tokens. */
  pricing?: { input?: number; output?: number };
  /** False when the CLI lists the model but says it cannot be used right now (e.g. "Update to
   *  2.1.255+ to use Fable 5.1"). Such a row is shown, and shown as unpickable — never hidden. */
  available?: boolean;
  /** The CLI's own one-line word about this model (why it is unavailable, what it is for). */
  note?: string;
  /** Effort/reasoning levels the CLI reports FOR THIS MODEL (Claude Code's `supportedEffortLevels`,
   *  opencode's `variants`). Absent/empty = this backend reports no effort support for it, and the
   *  dashboard then offers no selector rather than a setting that would do nothing. */
  effortLevels?: EffortLevel[];
}

/** Models offered by one backend we actually profiled, plus where they came from. */
export interface ModelChoice {
  backend: ProfileBackend;
  /** `cli` = read from the installed CLI (claude/opencode); `fallback` = CLI unreachable, annotated sample. */
  source: 'cli' | 'fallback';
  /** Exactly where this roster came from, in the user's words — shown on the dashboard so nobody
   *  has to guess whether they are looking at live models or the built-in sample. */
  sourceNote: string;
  models: ModelInfo[];
}

/**
 * Where a selectable tracker root sits relative to the folder the window is open on. The three
 * groups the picker shows, and the only three it shows: the current folder itself, an ancestor
 * that holds a tracker, a descendant that holds one.
 */
export const TrackerRootKind = {
  /** The folder this window is open on. Offered whether or not it holds a `.guide/`. */
  current: 'current',
  /** An ancestor folder that already holds a `.guide/`. */
  parent: 'parent',
  /** A descendant folder that already holds a `.guide/`. */
  child: 'child',
} as const;
export type TrackerRootKind = (typeof TrackerRootKind)[keyof typeof TrackerRootKind];

/** One folder the board can be pointed at. Enumerated by the host; picked in the webview. */
export interface TrackerRootOption {
  /** Absolute path of the folder. This is the value the `setTrackerRoot` intent carries. */
  dir: string;
  kind: TrackerRootKind;
  /** Levels between this folder and the current one (0 for the current folder). Sort key. */
  distance: number;
  /** Whether the folder already holds a `.guide/`. False is a legal, selectable state: the board
   *  is then simply empty, and a tracker appears only when the user adds a task there. */
  hasTracker: boolean;
  /** The folder's own name, for the row's title. */
  label: string;
  /** Path relative to the current folder (`.` for it), so a row says WHERE it is, not just what
   *  it is called — two `packages/x/.guide` siblings are otherwise indistinguishable. */
  rel: string;
}

/** Webview -> host intents (user actions from the dashboard). */
export type WebviewIntent =
  | { type: 'boot' }
  | { type: 'createTask'; ask: string; verify?: string; summary?: string }
  | { type: 'deleteProfile'; name: string }
  | { type: 'parkAnswer'; taskId: string; questionId: string; answer: string }
  | { type: 'pickOpencode' }
  | { type: 'refreshAccounts' }
  | { type: 'resubscribe' }
  | { type: 'setActiveProfile'; name: string }
  | { type: 'setPaused'; paused: boolean }
  | {
      type: 'setRoleBinding';
      role: WorkerRole;
      profile: string;
      model?: string;
      effort?: EffortLevel;
    }
  | { type: 'setTrackerRoot'; dir: string }
  | { type: 'stopWorker'; agent: string }
  | { type: 'upsertProfile'; profile: Profile }
  | { type: 'webviewError'; message: string; stack?: string }
  | { type: 'webviewEcho' };

/** Host -> webview state pushes. */
export type HostMessage =
  | { type: 'error'; message: string }
  | { type: 'snapshot'; payload: BoardSnapshot };

/**
 * Everything the dashboard needs to render, in one serialisable object. This is the reactive
 * source of truth for the UI; it is rebuilt and pushed whenever the tracker or agent world
 * changes.
 */
export interface BoardSnapshot {
  connected: boolean;
  projectDir: null | string;
  /** The folder the board is CURRENTLY pointed at — the user's pick, or the default resolution.
   *  Null before activation has resolved one. */
  root?: null | string;
  /** True when `root` already holds a `.guide/`. False is normal and not an error: the board shows
   *  empty counts, and a tracker is created only if the user adds a task in that folder. */
  rootHasTracker?: boolean;
  /** Every folder the board can be switched to, already in picker order (current, then parents
   *  with a tracker nearest-first, then children with one nearest-first). */
  roots?: TrackerRootOption[];
  /** Sticky host-side health message (e.g. missing SurrealDB binary, daemon timeout). Null when healthy. */
  error?: null | string;
  counts: BoardCounts;
  tasks: BoardTask[];
  questions: BoardQuestion[];
  agents: BoardAgent[];
  lane: LaneState;
  dev?: {
    guideCmd: string;
    model: string;
    /** Configured worker profiles (selected model ids, account labels — never credentials). */
    profiles: Profile[];
    /** Who does which kind of work. */
    roles: RoleBinding[];
    activeProfile: string;
    /** Claude Code credential profiles discovered on this machine ('' = default sign-in). */
    claudeAccounts: { name: string; account?: string }[];
    /** Models each in-use backend's CLI truly offers (with capabilities/limits), for role pickers. */
    modelChoices: ModelChoice[];
    /** True until discovery has landed — the model pickers are disabled (and show a placeholder)
     *  rather than inviting clicks against the not-yet-profiled sample. */
    modelsLoading: boolean;
    /** Whether the opencode binary resolves on this machine. */
    opencodeAvailable: boolean;
    /** Resolved path to the opencode binary (automatic lookup or the user-picked one); null when missing. */
    opencodePath: null | string;
    /** Whether the dedicated validate pass is enabled (a `validate` role is bound). */
    validateEnabled: boolean;
    /** Automatic gate watcher on (work spawns without pressing buttons). */
    watchEnabled: boolean;
  };
}

export interface BoardCounts {
  open: number;
  active: number;
  parked: number;
  questions: number;
  doneToday: number;
  triaging: number;
  unprocessed: number;
}

export interface BoardTask {
  id: string;
  ask: string;
  state: 'blocked' | 'done' | 'in_progress' | 'open';
  /** The tracker's own state, kept for precise labels (e.g. `questions`, `clarify`). */
  stateRaw?: 'archived' | 'clarify' | 'done' | 'in_progress' | 'open' | 'questions';
  summary?: string;
  verify?: string;
  why?: string;
  acs?: string[];
  tags?: string[];
  acsTotal?: number;
  priority?: string;
  linked?: number;
  files?: number;
  createdAt?: string;
}

/** An open embedded question the dashboard can answer while workers keep running. */
export interface BoardQuestion {
  /** The `TaskQuestion.id` — `q` + 6 chars, the ONLY selector the answer page accepts. */
  id: string;
  /** Short id of the task the question is parked on. */
  taskId: string;
  ask: string;
  verify?: string;
  /** ISO timestamp string of when the question was parked (for ordering oldest-first). */
  askedAt?: string;
}

export interface BoardAgent {
  /** e.g. `guide-worker` / `guide-triage-worker` / `guide-validate-worker` */
  name: string;
  role: WorkerRole;
  alive: boolean;
  briefed: null | string;
}

/**
 * What one lane is doing, as the Board paints it. `paused` and `held` are deliberately separate
 * words for separate things: `paused` is the USER's choice (the start/pause control is off), while
 * `held` is the lane being unable to spawn on its own — an unbound profile, or a row that stayed
 * servable after the supervisor's attempt cap. Painting them the same would tell the user their
 * own switch stopped the lane when in fact the configuration did.
 */
export const LanePhase = {
  /** Attached, nothing to do — waiting on the live subscription. */
  idle: 'idle',
  /** One worker is running in this lane. */
  working: 'working',
  /** Cannot spawn without a fix: lane unconfigured, or the attempt cap was reached. */
  held: 'held',
  /** Automatic spawning is switched OFF by the user. */
  paused: 'paused',
} as const;
export type LanePhase = (typeof LanePhase)[keyof typeof LanePhase];

export interface LaneState {
  /** The user's start/pause switch: true = no new worker will be spawned in either lane. */
  paused: boolean;
  /**
   * True while paused AND a worker that was already running has not returned yet. Pause never
   * kills a worker mid-edit — it stops the NEXT one — and the Board has to say so, or a worker
   * still on screen after pressing pause reads as the button not working.
   */
  finishing: boolean;
  task: LanePhase;
  triage: LanePhase;
  waitingAgent: null | string;
  /**
   * What pressing "Continue work" would pick up FIRST, so the action can say what it will do
   * instead of being a bare switch. The task half is the tracker's own next-task walk
   * (`nextLeaf`); `messages` is the count of unprocessed messages the triage lane would take.
   * Null task + zero messages = nothing to continue, and the board says so.
   */
  nextUp?: { taskId: null | string; taskSummary: null | string; messages: number };
}
